# Ratten R3 试点

此版本直接使用两个固定版本的 CLI。离线测试使用本机 Unix socket、SO_PEERCRED、模拟 CLI 回执、临时 Git 仓库与 SQLite。真实 CLI 输出、嵌套命名空间、登录续期、内存和回收仍需实测。启动真实任务会产生费用。

## hpv 准备

由管理者按下表准备环境，安装包和目录要与下表一致。

| 项目 | 要求 |
| --- | --- |
| apt | Ubuntu 发行版 bubblewrap、python3、git、ca-certificates。只用 /usr/bin/bwrap 和 /usr/bin/python3，不修改全局内核开关或 AppArmor |
| Node | /opt/node-v24.24.0/bin/node。root 持有，普通用户不可写 |
| npm | 在 /opt/ratten-tools 下全局安装 @anthropic-ai/claude-code@2.1.353 与 @openai/codex@0.179.0，保留平台可选依赖和安装步骤，确保 bin/claude 与 bin/codex 可执行且 root 持有 |
| Linux 身份 | ratten 与 ratten-runner 为不同的非特权用户，各自启用 linger。共享目录 /srv/ratten/ipc 为 2770，属主 ratten-runner，组 ratten-ipc，组内只放两个用户 |
| 服务代码 | 各自在 ~/ratten 按同一审定提交安装，互相不可写。各自设置 umask 077 并用固定版本 Node 执行 npm ci --ignore-scripts --no-audit --no-fund |
| 联调仓库 | 小型、无秘密的测试仓，只使用可信验收脚本。执行者能访问该仓内容和自己席位的登录信息，使用可撤销的低额度专用账号 |

### 执行侧 ratten-runner

1. 将 [arena.yaml](../examples/arena.yaml) 放在 ~/.config/ratten/arena.yaml，文件必须归 ratten-runner 所有，权限 0600，使用绝对路径，不允许软链接或多重硬链接。在专用终端为各席位分别初始化登录目录。不要复制任何人的 HOME、粘贴密钥到聊天、复用个人 profile 或使用全局 API key。Claude 席位用独立 HOME 和 CLAUDE_CONFIG_DIR 执行 claude auth login，Codex 席位用独立 HOME 和 CODEX_HOME 执行 codex login。对应样例应分别得到下列文件，权限 0600，属主 ratten-runner，不能是链接。
   - ~/seats/claude-a/.claude/.credentials.json
   - ~/seats/codex-a/.codex/auth.json
2. 每个临时席位只挂自己的登录文件，写入不了原件。凭据可被该席位读取，过期后须在外部重新登录。没有默认账号兜底。每次启动创建新的私有 ~/work/home-*，只将它挂为该席位的 HOME。正常退出并提取型号后清理，异常断电、停止未确认或清理失败时可能留有原始会话，须由该账号核实进程已退出再清理，不要上传或备份这些目录。初始配置只给两席，若要四席须增加两套独立目录和相应登录。将 actors 中占位型号替换为各账号实际可用的固定 ID。
3. 在 ~/ratten 运行以下预检。执行端逐席启动 bwrap 验证 CLI 固定版本和登录。模型清单由配置指定，实际型号在任务返回后校验。额度未知允许启动，明确的额度错误记 no_quota，释放席位。

   ```sh
   export PATH=/opt/node-v24.24.0/bin:/usr/bin:/bin
   node src/cli/arena.ts check ~/.config/ratten/arena.yaml
   ```
4. 检查成功后安装 [用户服务模板](ratten-arena.service)。服务启动会重复预检。等待日志出现 capacity 并确认 socket 的组是 ratten-ipc，权限 0660，再启 App。没有正常完成预检前，不应发送任务。

   ```sh
   install -d -m 700 ~/.config/systemd/user
   install -m 600 ops/ratten-arena.service ~/.config/systemd/user/
   systemctl --user daemon-reload
   systemctl --user enable --now ratten-arena.service
   journalctl --user -u ratten-arena.service -n 10
   ```

内存按每席预检时各次调用后 /proc/*/smaps_rollup 的 PSS 合计取最高样本，再加 extraPerSeatMiB。容量为可用内存减 reserveMiB 后除以该值向下取整，上限为配置席位数。连一席都容不下则拒绝启动。执行期间有同类席位空闲且实时余量充足才启动，否则等待，仍受计划时限约束。采样不能覆盖运行中所有峰值，需用真实任务复测并调整余量。建议初始至少预留 3 GiB，另给每席 1.5 GiB 浮动余量。预检数字由机器产生，不能用离线样例代替。

### App 侧 ratten

按 [App 操作说明](service.md) 设置身份、负责人绑定、授权名单和主机限额。把实例的执行器配置改为下段，地址须与执行侧一致。

```yaml
executor:
  mode: direct
  address: unix:///srv/ratten/ipc/arena-a.sock
```

将受信工作流目录的 models.yaml 中 alpha 和 beta 的值分别换成 arena.yaml 两个实际 actor 的完整对象。模型、家族、CLI、推理强度须一致。示例工作流专用于离线测试，真实联调建议另建配置副本，将 stepMs 和 runMs 分别调至 180000 与 900000，使用获准的测试套件、预算和任务单。先 check 再 start。同一 ratten 用户下不要同时运行 direct 和 simulation 实例。它们共用主机队列，实际会话容量不同会触发 HOST_POLICY_MISMATCH。两端须同时更新到同一版本，R3 的停止回执协议和执行配置摘要已变化。真实与模拟使用独立状态目录，切换步骤见 service.md。执行服务身份、配置摘要或版本不符会拒绝执行，绝不回退模拟。

### 热点验证与结果边界

- 只允许认证过的对端操作。控制端传递冻结计划、摘要、步骤身份及文件，执行端匹配声明的角色和目录，按模板构造指令。同 run 同 step 只允许启动一次。双方通过连接本身读取对方实际 UID。协议没有传入 shell、环境变量或宿主目标路径的操作。身份认证信任 ratten 控制进程给出的计划，不能抵御该身份自身被接管。
- 每次只传普通文件、路径和执行位，最多 2000 个文件、16 MiB。写手和审核席分别绑定可写、只读的 /work 副本。模型在 /work 读取源文件，无 Git 历史。提示词通过标准输入发送，最高 120000 字节，单轮标准输出上限 8000000 字节。超限时该轮失败。
- 直接运行 claude -p --verbose --output-format stream-json 或 codex exec --json。写手可以编辑工作区，审核端使用只读挂载。两者都要有完整的成功事件、最终回复和正常退出码。审核格式修复使用同一席位的 --resume 或 exec resume，加上首轮返回的完整 UUID。子进程运行期间控制端持续等待同一个请求，取消通过关闭命名空间主管的输入结束整席。
- Claude 逐条读取主会话 assistant.message.model。Codex 通过 thread.started 的 thread_id 关联退出后的 rollout，读取 session_meta.id 和每轮 turn_context.model。实时输出中的 item.completed 错误项 model rerouted 记录换后型号。该事件不随 rollout 保存。未使用 --ephemeral。本地记录无法独立证明后端路由。
- 写手或审核席型号缺失、换型或不符会在该步骤提前失败，不继续派工。交付物按原始清单和 Git 忽略规则收集，停止未确认时保留席位。
- 人工选择为默认值。将工作流改为 selection: auto 可自动选定合格候选，优先审核发现问题总数少的，同分取计划中靠前的一份。自动选定入库，不会推送。负责人在网页导出时重新校验模型记录、封存树和补丁摘要。
- 首次试点先核对真实 CLI JSON、实际登录路径、模型可用性、内存、只读挂载、会话退出和取消后的资源回收。沙箱共享主机网络且账号可读，缺少专用模型网关，勿接入敏感仓库。先停止 App，再停止执行服务。备份时一并保存执行端 operations.db，避免丢失防重派记录。

## 每个工作流的工具策略

配置写入 workflows 下对应 YAML，省略时使用下列默认值。参数会进入计划摘要，发起人无法覆盖。

```yaml
tools:
  claudeWriter: [Read, Glob, Grep, Edit, Write, Bash]
  codexSandbox: nested
```

Claude 写手按清单获准使用 Bash，能自行运行命令和测试。审核者固定只提供 Read、Glob、Grep。Codex 默认分别使用 workspace-write、read-only。先在获准的 hpv 试点仓检查嵌套沙箱是否可用。若因嵌套限制失败，可由配置管理员将 codexSandbox 改为 outer。此项向 Codex 传 danger-full-access，仍在外层 bubblewrap 内运行，审核席的 /work 仍为只读挂载。程序不会遇错自动切换。两种模式下席位均能访问主机网络和自己的登录文件。
