# Racer R3

常驻服务的启动、身份与并发配置见 [hpv 操作说明](ops/service.md)。R3 的真实执行端见 [CLI 席位操作说明](ops/arena.md)。start 会实际收发 Raft 消息，选择 direct 还会调用模型，默认示例仍为模拟。

TypeScript 离线引擎。适用于可信的本机小型 Git 样例。使用真实 Git、SQLite 和本地测试进程。FakeExecutor 固定写入内容为 42 的 answer.txt 并返回模拟审核结果。两位模拟作者可以产出同一棵树，各自的测试与审核证据仍独立。所有结果标为模拟，不能用来证明真实模型身份、隔离或代码质量。Raft 入口已接 SDK 接口，默认示例只在内存通信。离线示例没有真实 Orca 调用、模型流量、推送或发布动作。

## 复跑

Linux、Node.js 24.12+、Git 和 /usr/bin/python3。已测 Node 24.22.3。首次安装依赖需要 npm 源或已有缓存，之后测试和示例都在本机完成。收到 bundle 时先在空目录旁执行以下命令。

```sh
git clone racer-r2.3.bundle racer
cd racer
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm run demo:raft
```

## 在私聊中使用 Racer

`npm run demo:raft` 用 FakeRaft、FakeExecutor 和临时 Git 仓库运行一次完整示例。模拟 agent 提交预览、带摘要执行，再由获准的人选择、导出和检查补丁。无需配置身份或访问服务器。成员与仓库映射样例见 [examples/raft.yaml](examples/raft.yaml)。

| 单行消息 | 规则 |
| --- | --- |
| `plan v1 repo=demo` | 本消息带唯一的任务单附件，内容见 [examples/request.yaml](examples/request.yaml)。返回完整计划编号和摘要 |
| `run v1 plan=<UUID> expected=<64位小写摘要>` | 无附件，原发起人在原会话使用。预览 15 分钟有效，启动时重算摘要，漂移即拒绝。同一预览仅对应一轮 |
| `run v1 repo=demo key=trial_1` | 单步启动只对人开放，带同样的唯一任务单。key 可省，默认以完整消息 UUID 去重 |
| `status run=<UUID>` 与 `cancel run=<UUID>` | 查看状态或取消。接收新提醒后最迟在当前批次结束时处理取消 |
| `pick run=<UUID> candidate=1` | 人工选择时由负责人在自己的私聊选定一份合格候选，锁定补丁摘要。不能改选，不推送仓库 |
| `report run=<UUID>` 与 `export run=<UUID> candidate=1` | 仅负责人可查报告或导出已选定且重新验过的补丁 |

- 上表的占位符应换成真实值。命令只认完整一行、固定空格和大小写。默认只接收直接私聊，无须 @。不处理私聊中的线程。核对真实服务器 ID、成员 ID、发送者类型、会话 ID 和目标字符串。忽略自己、系统、委托、编辑、引用、转发和生成视图。缺少关键字段拒绝。任务单上限 64 KiB，只读绑定附件，不扫描正文或附件寻找命令。
- 人自己发起时仅向本人回复。agent 必须走两步预览，完成后在原私聊收到编号和报告，可原样转述或总结。Racer 也会主动私聊该 agent 预先绑定的负责人，发送独立的报告附件。agent 可查自己任务的状态或取消，不能替人确认或导出。这约束单条消息的影响，无法证明获准 agent 的两条有效命令均出于人类意图。测试与模型输出不会进入命令解析器。回帖正文无提及、频道引用、错误原文或用户输入。
- 保护规则冻结到计划并在封存时检查新增、删除、改名两侧及权限变化。默认保护 CI、测试和验收脚本等，详见 src/plan 和 src/seal。可在每个仓库的 protectedPaths 增加相对文件或目录路径。触发后标为 manual_review，不能选取或导出。默认规则无法覆盖每个仓库的自定义测试入口。
- 真实执行按 [会话记录](ops/arena.md) 核对型号。Claude 取助手回复的 message.model，Codex 取 turn_context.model，发生 model/rerouted 时记录换后型号。缺记录、换型或型号不符均不能选定。工作流默认 `selection: manual`。设为 `selection: auto` 时按合格候选的审核问题数升序、计划顺序选取，完成消息注明 auto_selected 编号，导出仍仅限负责人。不能在任务附件里覆盖这个选项。

- 负责人、会话和原发起人随预览和执行记录固定下来。替换负责人不会授予新负责人查看旧任务的权限。配置应由控制端独占并原子替换，使用固定绝对路径。投递前重新检查名单和会话映射，撤权时取消后续调度、丢弃待发消息。已送达的内容无法追回。

### 适配与恢复

`src/raft/member.ts` 导出 member({ state, policyFile, raft, engine })。传入受信状态目录、策略文件、RaftPort 和 RaceEngine 接口。sync() 执行一次，serve(signal) 监听并合并唤醒、每 30 秒补查收件箱。关闭前中止信号、等待 serve 返回，再调用 close() 并由调用方关闭引擎。每个成员只运行一个消费者。收件记录和引擎状态必须一起保管、恢复，不能让别的客户端代读该成员的收件箱。

- 入口只从 inbox.check 的 cursor 模式取命令。游标与原始命令、完整 UUID、会话、发送者和时间在 SQLite 同一事务提交。下一次请求才带已存 since。重启后补处理未完成项，唤醒本身不能触发命令。
- 发送前持久化受控回复、附件和发送键。丢回执重用同一发送键和已登记附件 ID。上传成功但未保存 ID 时重试可能产生未引用附件。服务端要求补读时保留待发项，不强制绕过。状态按 raft-agent-status.v1 使用 activity 接口发送 online、working、error。
- src/raft/sdk.ts 提供 SdkRaft({ serverUrl, credential })，使用固定版本的 @botiverse/raft-sdk/agent。状态上报单独走同源 HTTPS。没有默认读取运行环境中的密钥，真实收发仅由显式启动的常驻服务开启。真实 SDK 仅通过注入内存 HTTP 响应验证。接入前需在获批环境验证原始发送者与私聊 ID、游标重投、发送被暂缓后的恢复、私聊绑定、撤权和附件权限。SDK 按名字发送，最终检查与服务端写入仍是两次操作，运行期间不要重命名或重用会话名称。

## 两写互审

在仓库根目录运行。下面的脚本为每次示例新建专用目录，原仓库保持不变。将脚本里的请求文件换成一份把 workflow 改为 solo 的副本，即可跑一写一审。

```sh
set -eu
tmp=$(mktemp -d)
repo="$tmp/source"
git init -q -b main "$repo"
git -C "$repo" -c user.name=Demo -c user.email=demo@example.invalid commit -qm base --allow-empty
racer() { node src/cli/main.ts "$@" --state "$tmp/state"; }
req=examples/request.yaml
racer plan --request "$req" --repo "$repo" > "$tmp/plan.json"
digest=$(node -p 'require(process.argv[1]).plan_sha256' "$tmp/plan.json")
racer run --key demo --request "$req" --repo "$repo" --expected "$digest" > "$tmp/run.json"
id=$(node -p 'require(process.argv[1]).run_id' "$tmp/run.json")
racer status --id "$id"
racer report --id "$id"
racer export --id "$id" --candidate 1 --out "$tmp/one.patch"
git -C "$repo" apply --check --index "$tmp/one.patch"
echo "$tmp"
```

默认读取 examples，可给 plan 和 run 传相同的 --config 目录。plan 会打印完整本地计划，可能含任务正文和路径，不应转发。run 返回汇总，complete 表示执行结束，检查 eligible 和逐项原因才能判断是否有可选结果。编号从 1 开始。export 只写入新文件，导出前再次验证。请把状态目录和补丁当作私有源码保管。

在另一终端用相同的状态目录运行以下命令。run --id 恢复已存计划，cancel 阻止后续工作和迟到提交。运行时 outcome 为 null。进入终态后 outcome 保留 complete、expired 或 cancelled。若仍有会话未确认停止，status 显示 stop_pending，确认后恢复为原结局。结果资格和导出始终按 outcome 判断。unconfirmed_stops 记录已登记启动意图但尚未确认停止的数量。已结束的任务不能靠重复取消改写历史。

```sh
node src/cli/main.ts run --state <state-dir> --id <run-id>
node src/cli/main.ts cancel --state <state-dir> --id <run-id>
```

## 免改代码配置

- models.yaml 定义模型、家族、工具、推理强度和别名。按规范型号和家族检查自审。R1 要求每条审核边跨家族。
- workflows/*.yaml 声明席位、审核人、依赖、阻断级别、格式重试和限额。把 review 的依赖从 [test] 改为 [seal] 允许测试与审核并行就绪。report 要求两者都完成。jobs 预算按每位作者一次加每位审核者最坏发送次数计。初次任务与重格式化都计入，继续等待原请求不计。parallel 限制并发领取数，本地 Git 和测试调用同步执行。
- 单次 request.overrides 仅允许工作流 allow 注册的字段。示例只开放 formatRetries。可选的 lanes 和 suite 覆盖也必须通过完整校验。不能从请求传命令。
- templates/*.md 是冻结的指令正文。suites.yaml 引用可信 suites/*.mjs 单文件测试。测试以还原目录为 cwd，允许使用 Node 内置模块，无外部依赖。退出码 0 通过、1 不通过。未捕获异常、其他退出码和超时视为执行错误。baseline 缺省应通过，本例明确为 fail，要求先复现缺失答案，再验证修复。
- review 只接受 JSON，字段为 verdict (pass 或 reject) 和 findings 数组。每条含 severity、path、line、reason、reproduce。reject 必须有依据。critical 永远阻断，major 按 blockOn 决定。格式错误仅在原会话要求重新格式化。

## 开发和审阅边界

| 目录 | 职责 |
| --- | --- |
| src/config、src/plan | 严格 schema 与覆盖白名单，展开依赖和矩阵，规范化计划并计算 SHA-256。模板正文、测试源码、限额、基线提交和解析后的模型都进计划 |
| src/store | node:sqlite 的 run、step、attempt、lease、receipt 五张表。按主体和请求键去重，同键异输入报错。同键重放不重新解析分支或读取可变配置 |
| src/engine、src/cli | preview、Engine.start/run/tick/status/report/cancel/export。调用端提供已验证主体、稳定请求键、受信目录和可选预览摘要。CLI 固定主体 local。后续远程入口须自行鉴权、限定仓库并校验每次读写归属 |
| src/executor | launch、send、wait、read、stop 接口与可注入故障的 FakeExecutor。请求与会话必须吻合，只有 done、own、success 同时成立才进入结果检查 |
| src/seal、src/verify | 确认停止后重建临时索引，匿名提交仅以冻结基线为父。独立还原补丁并校验树，在不同副本测试和只读审核。导出按同一份补丁和相同树校验 |
| src/review、src/report | 严格结构化审核与固定模板报告。正文只含运行编号、状态、原因枚举和计数。失败不会丢掉另一条候选记录 |

先落库操作意图，再调用执行器。按租约轮次拒收过期结果。重启后可在步骤边界继续。已发意图缺回执或活跃步骤租约过期均保守记为 unknown，不自动重派。仍有有效租约时 run 可能返回 running，租约到期后再次 run --id 驱动收尾。本地 CLI 没有后台守护进程，真实端已支持整席停止确认，断线后的主动对账仍待补充。

R1 从 Git 原始 blob 按字节恢复基线、写手、测试和审核副本，不执行 .gitattributes 声明的换行或过滤转换。每个席位独立保存 refs/racer/<lane>。

R1.5 的执行器只支持本机可信测试仓，状态目录由控制程序独占。只支持 UTF-8 文件名。普通文件树上限 2000 文件和 16 MiB，拒绝软链、硬链、子模块、嵌套仓库、node_modules 和常见 .env 文件。只读权限和 Node 权限参数不能提供跨用户或网络隔离，也不能识别任意秘密。离线复跑不要使用生产仓库、真实凭据或不可信配置。示例状态保留在输出目录，复核后可清理。

测试在 test/ 下。check 覆盖编译拒绝和摘要，snapshot 覆盖六类 Git 变化，replay 覆盖 16 个并发请求和过期租约，structure 覆盖两种完成顺序、双故障、取消、证据错配与模拟消息重投，cli 通过独立进程运行六个命令。

R1.1 把每个会话里实际收到的消息序号和命令、游标一起提交。重启时回帖带原命令和该会话最近的已读序号（SDK 最多 2500 个），不拿全局游标代替未读证明。仅因会话资料卡被暂缓时核对卡片、重试一次，遇到新消息先补读并处理取消等指令，再以同一发帖键重试。仍然暂缓的回帖留到下一轮，其他回帖继续。任务附件上限 64 KiB，按声明大小和实际流量两次检查。命令触发的引擎异常统一回复固定拒绝，数据库异常保留现场以供恢复。
