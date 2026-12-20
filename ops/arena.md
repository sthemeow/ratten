# Orcaft R2 试点

这一版提供真实执行服务和 Raft 成员端适配器。离线验证使用真实 Linux Unix socket、系统 Python 的 SO_PEERCRED、临时仓库和 SQLite。测试中用 v1.4.316 源码构造 CLI 回执，未用真实模型、真实用户凭据或生产 Raft。以下是获准联调后的步骤。预检可能联网查询模型目录、认证与额度，启动服务后发起任务会产生费用。

## hpv 准备

由管理者按 hpv-setup-v2.sh 部署，安装包和目录要与下表一致。

| 项目 | 要求 |
| --- | --- |
| apt | Ubuntu 发行版 bubblewrap、python3、git、ca-certificates。只用 /usr/bin/bwrap 和 /usr/bin/python3，不修改全局内核开关或 AppArmor |
| Node 与 Orca | /opt/node-v24.24.0/bin/node 和 /opt/orca-server-1.4.316/bin/orca-ide。root 持有，普通用户不可写 |
| npm | 在 /opt/orcaft-tools 下全局安装 @anthropic-ai/claude-code@2.1.353 与 @openai/codex@0.179.0，保留平台可选依赖和安装步骤，确保 bin/claude 与 bin/codex 可执行且 root 持有 |
| Linux 身份 | racer 与 orca-racer 为不同的非特权用户，各自启用 linger。共享目录 /srv/racer/ipc 为 2770，属主 orca-racer，组 racer-ipc，组内只放两个用户 |
| 服务代码 | 各自在 ~/orcaft 按同一审定提交安装，互相不可写。各自设置 umask 077 并用固定版本 Node 执行 npm ci --ignore-scripts --no-audit --no-fund |
| 联调仓库 | 小型、无秘密的测试仓，只使用可信验收脚本。执行者能访问该仓内容和自己席位的登录信息，使用可撤销的低额度专用账号 |

### 执行侧 orca-racer

1. 将 [arena.yaml](../examples/arena.yaml) 放在 ~/.config/orcaft/arena.yaml，文件必须归 orca-racer 所有，权限 0600，使用绝对路径，不允许软链接或多重硬链接。在专用终端为各席位分别初始化登录目录。不要复制任何人的 HOME、粘贴密钥到聊天、复用个人 profile 或使用全局 API key。Claude 席位用独立 HOME 和 CLAUDE_CONFIG_DIR 执行 claude auth login，Codex 席位用独立 HOME 和 CODEX_HOME 执行 codex login。对应样例应分别得到下列文件，权限 0600，属主 orca-racer，不能是链接。
   - ~/seats/claude-a/.claude/.credentials.json
   - ~/seats/codex-a/.codex/auth.json
2. 每个临时席位只挂自己的登录文件，写入不了原件。凭据可被该席位读取，过期后须在外部重新登录。没有默认账号兜底。一次性 HOME 和 Orca 数据目录在退出时消失。初始配置只给两席，若要四席须增加两套独立目录和相应登录。将 actors 中占位型号替换为各账号实际可用的固定 ID。
3. 进入 ~/orcaft 后运行以下预检。它逐席真建 PID 命名空间、验证命令行版本和登录，再启动仅回环、无配对、无自动升级的临时服务。核对 status.runtime.appVersion、installed、agent models 和 account list。缺任一必要条件拒绝启动，用量接口不可读标 unknown。每席用 `serve --port 0 --json` 让系统分配端口，从 `orca_server_ready.boundEndpoint` 读取实际端口，核对 127.0.0.1、配对禁用和本机 status 的 runtimeId。输出仅有版本、席位名、预检当次端口、额度百分比、内存和容量，不含账号原文。

   ```sh
   export PATH=/opt/node-v24.24.0/bin:/usr/bin:/bin
   node src/cli/arena.ts check ~/.config/orcaft/arena.yaml
   ```
4. 检查成功后安装 [用户服务模板](orcaft-arena.service)。服务启动会重复预检。等待日志出现 capacity 并确认 socket 的组是 racer-ipc，权限 0660，再启成员。没有正常完成预检前，不应发送任务。

   ```sh
   install -d -m 700 ~/.config/systemd/user
   install -m 600 ops/orcaft-arena.service ~/.config/systemd/user/
   systemctl --user daemon-reload
   systemctl --user enable --now orcaft-arena.service
   journalctl --user -u orcaft-arena.service -n 10
   ```

内存按每席预检时各次调用后 /proc/*/smaps_rollup 的 PSS 合计取最高样本，再加 extraPerSeatMiB。容量为可用内存减 reserveMiB 后除以该值向下取整，上限为配置席位数。连一席都容不下则拒绝启动。执行期间有同类席位空闲且实时余量充足才启动，否则等待，仍受计划时限约束。采样不能覆盖运行中所有峰值，需用真实任务复测并调整余量。建议初始至少预留 3 GiB，另给每席 1.5 GiB 浮动余量。预检数字由机器产生，不能用离线样例代替。

### 成员侧 racer

按 [成员操作说明](service.md) 设置身份、私聊绑定、授权名单和主机限额。把实例的执行器配置改为下段，地址须与执行侧一致。

```yaml
executor:
  mode: orca
  address: unix:///srv/racer/ipc/arena-a.sock
```

将受信工作流目录的 models.yaml 中 alpha 和 beta 的值分别换成 arena.yaml 两个实际 actor 的完整对象。模型、家族、CLI、推理强度须一致。示例工作流专用于离线测试，真实联调建议另建配置副本，将 stepMs 和 runMs 分别调至 180000 与 900000，使用获准的测试套件、预算和任务单。先 check 再 start。同一 racer 用户下不要同时运行 orca 和 simulation 实例。它们共用主机队列，实际会话容量不同会触发 HOST_POLICY_MISMATCH。两端须同时更新到同一版本，R2.1 的停止回执协议和执行配置摘要已变化。真实模式与模拟模式切换前必须排空已接收命令、运行和回帖，核实现场后再改配置。执行服务身份、配置摘要或版本不符会拒绝执行，绝不回退模拟。

### 热点验证与结果边界

- 只允许认证过的对端操作。控制端传递冻结计划、摘要、步骤身份及文件，执行端匹配声明的角色和目录，按模板构造指令。同 run 同 step 只允许启动一次。双方通过连接本身读取对方实际 UID。协议没有传入 shell、环境变量或宿主目标路径的操作。身份认证信任 racer 控制进程给出的计划，不能抵御该身份自身被接管。
- 每次只传普通文件、路径和执行位，最多 2000 个文件、16 MiB。写手和审核席分别绑定可写、只读的 /work 副本。使用 repo add --kind folder，避免执行仓库初始化或共享 Git 元数据。临时目录不提供 Git 历史。任务与匿名补丁组成的首条 CLI 消息上限 120000 字节；CLI 参数可能在主机进程列表可见，禁止包含秘密。
- 先空启动 structured，核对 send 和 wait 的会话号、请求号，超时只续等原请求。只有 done + own + success 才读本回合最终答复，写手还须通过封存与验收。1.4.316 的 agent read 最多返回末尾 100 条，没有翻页参数。用 state=done 核实最后一条助手回复属于本回合。仅旧记录缺失或被缩短时，报告提示「对话记录已截断」，完整的最终答复仍可用。末条缺失、缩短或未完成时记 final_missing。SQLite 的 transcript 回执只记轮次、窗口可见条数和截断标志，联调时逐回合核对，截断时不能从窗口推算历史总条数。
- 席位退出后才收集写手文件。以输入清单认定已跟踪文件，保留修改和删除。用独立临时 Git 目录按工作区 .gitignore 规则筛选新增文件，跳过 node_modules/，交付范围内的软链接和硬链接仍会被拒绝。即使退出码非零或交付物不合规，只要已确认退出就释放席位并给出失败原因。未确认退出或 15 秒内没有收到停止确认时保留 stop_pending 和名额，核实现场后处理，不能靠删库重发。临时席没有图形现场查看，既有共享 Orca 不接任务。
- v1.4.316 的公开契约只能验证请求型号。SQLite 按每次 send 记录请求、会话及家族和型号一级证据；实际型号未知。二级须有独占强制路由和调用记录，三级须有可信提供方回执。此版没有接入这两种来源。通过测试和审核的候选仍标 model_unverified，正式 eligible 不增加。没有自动选择或推送。
- 试点人工选择须由授权人先发送正常 pick。确认看到 cross_model_requested_unverified 警告并接受风险后，同一人原会话重发同一条 pick，末尾追加空格及警告中的 confirm=完整编号。只允许选中该候选的授权人导出该补丁，导出时重新验树。收到警告前的预发确认不会被接受。
- 首次试点先核对真实 CLI JSON、实际登录路径、模型可用性、内存、只读挂载、会话退出和取消后的资源回收。沙箱共享主机网络且账号可读，缺少专用模型网关，勿接入敏感仓库。先停止成员，再停止执行服务。备份时一并保存执行端 operations.db，避免丢失防重派记录。
