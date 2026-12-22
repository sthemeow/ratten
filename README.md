# Ratten R4

Raft App 将一次编码任务编译成固定的计划。每个候选使用独立的 Git worktree，执行服务直接调用当前用户已登录的 Claude Code 或 Codex CLI。Web 和 agent 共享同一套预览、运行、测试、审核与报告逻辑。只有负责人可在网页选定和导出补丁。没有推送、开 PR 或自动合并。

- [Raft App 注册、访问控制、服务与事件](ops/service.md)
- [CLI 席位、认证、并发与联调](ops/arena.md)

## 复跑

Linux、Node.js 24.12+、Git。已测 Node 24.24.0。首次安装依赖需要 npm 源或已有缓存，之后测试和示例都在本机完成。收到 bundle 时先在空目录旁执行以下命令。

```sh
git clone ratten-r4.bundle ratten
cd ratten
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm run demo:app
```

demo:app 通过本机临时端口、模拟 OAuth、真实 Git 和 SQLite 验证七个动作及网页后端。FakeExecutor 写入内容为 42 的 answer.txt 并返回模拟审核结果。两个候选可以生成同一棵树，各自的证据仍独立。复跑不调用在线模型、生产 Raft 或真实账号。

## Run a task in the App

Sign in with Raft. Choose a pipeline and a repository, then enter a title, objective and one acceptance criterion per line. Check the repository, base commit, [repository test commands](ops/service.md#repository-tests), models and estimate before starting a run. The theme menu in the header follows the system by default. Choose Light or Dark to override it in this browser.

Recent tasks include runs you started and agent runs you own. Review file lists, paginated text diffs, tests and findings for each candidate. Binary changes show up in the file list. The pilot uses manual selection. Only the owner can confirm a choice and download the selected patch on the website. The choice is final. In automatic mode the eligible candidate with the fewest findings wins, with ties broken by plan order.

Agents send JSON objects to the registered actions. Use a name from the pipeline's `repos` list. The service resolves the path and base locally.

| Action | Input | Result |
| --- | --- | --- |
| list_pipelines | {} | Permitted pipelines, repository names and estimates |
| describe_pipeline | pipeline | Allowed repositories, models, roles and limits |
| preview | pipeline, repo, task | Repository, base commit, preview, plan_sha256, expiration and plan summary |
| run | preview, expected | Run ID, status and queue position. Pass the full plan_sha256 as expected. |
| status | run | Status, queue position, selection and candidate results |
| report | run | Status and report with CLI usage, cost when available and bounded repository test output. Excludes patches and raw reviews. |
| cancel | run | Prior outcome or cancellation status. Unconfirmed stops retain their seats. |

Example preview request

```json
{"pipeline":"race","repo":"fixture","task":{"title":"Answer fixture","objective":"Write answer.txt containing 42.","acceptance":["The file contains the correct number."]}}
```

Only the caller who created a preview can start it. Unused previews expire after 15 minutes. Retrying the same start returns the original run. Create a new preview to start a separate run or to pick up changes to the workflow, models or base commit.

## 两写互审

在仓库根目录运行。下面的脚本为每次示例新建专用目录，原仓库保持不变。将脚本里的请求文件换成一份把 workflow 改为 solo 的副本，即可跑一写一审。

```sh
set -eu
tmp=$(mktemp -d)
repo="$tmp/source"
git init -q -b main "$repo"
git -C "$repo" -c user.name=Demo -c user.email=demo@example.invalid commit -qm base --allow-empty
ratten() { node src/cli/main.ts "$@" --state "$tmp/state"; }
req=examples/request.yaml
ratten plan --request "$req" --repo "$repo" > "$tmp/plan.json"
digest=$(node -p 'require(process.argv[1]).plan_sha256' "$tmp/plan.json")
ratten run --key demo --request "$req" --repo "$repo" --expected "$digest" > "$tmp/run.json"
id=$(node -p 'require(process.argv[1]).run_id' "$tmp/run.json")
ratten status --id "$id"
ratten report --id "$id"
ratten export --id "$id" --candidate 1 --out "$tmp/one.patch"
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

- models.yaml 定义模型、家族、工具、推理强度和别名。按规范型号和家族检查自审。要求每条审核边跨家族。
- workflows/*.yaml 声明席位、审核人、依赖、阻断级别、格式重试和限额。把 review 的依赖从 [test] 改为 [seal] 允许测试与审核并行就绪。report 要求两者都完成。jobs 预算按每位作者一次加每位审核者最坏发送次数计。初次任务与重格式化都计入，继续等待原请求不计。parallel 限制并发领取数，本地 Git 和测试调用同步执行。
- 单次 request.overrides 仅允许工作流 allow 注册的字段。示例只开放 formatRetries。可选的 lanes 和 suite 覆盖也必须通过完整校验。不能从请求传命令。
- templates/*.md 是冻结的指令正文。suites.yaml 引用可信 suites/*.mjs 单文件测试。测试以还原目录为 cwd，允许使用 Node 内置模块，无外部依赖。退出码 0 通过、1 不通过。未捕获异常、其他退出码和超时视为执行错误。baseline 缺省应通过，本例明确为 fail，要求先复现缺失答案，再验证修复。
- review 只接受 JSON，字段为 verdict (pass 或 reject) 和 findings 数组。每条含 severity、path、line、reason、reproduce。reject 必须有依据。critical 永远阻断，major 按 blockOn 决定。格式错误仅在原会话要求重新格式化。

## 开发和审阅边界

| 目录 | 职责 |
| --- | --- |
| src/config、src/plan | 严格 schema 与覆盖白名单，展开依赖和矩阵，规范化计划并计算 SHA-256。模板正文、测试源码、限额、基线提交和解析后的模型都进计划 |
| src/store | node:sqlite 的 run、step、attempt、lease、receipt 五张表。按主体和请求键去重，同键异输入报错。同键重放不重新解析分支或读取可变配置 |
| src/engine、src/cli | preview、Engine.start/run/tick/status/report/cancel/export。调用端提供已验证主体、稳定请求键、受信目录和可选预览摘要。CLI 固定主体 local。App 依据 Raft 身份与显式绑定执行授权 |
| src/executor | launch、send、wait、read、stop 接口与可注入故障的 FakeExecutor。请求与会话必须吻合，只有 done、own、success 同时成立才进入结果检查 |
| src/seal、src/verify | 确认停止后重建临时索引，匿名提交仅以冻结基线为父。独立还原补丁并校验树，在不同副本测试和只读审核。导出按同一份补丁和相同树校验 |
| src/review、src/report | 严格结构化审核与固定模板报告。报告包含运行编号、状态、原因、计数和型号来源。失败不会丢掉另一条候选记录 |

先落库操作意图，再调用执行器。按租约轮次拒收过期结果。重启后可在步骤边界继续。已发意图缺回执或活跃步骤租约过期均保守记为 unknown，不自动重派。仍有有效租约时 run 可能返回 running，租约到期后再次 run --id 驱动收尾。本地 CLI 没有后台守护进程，真实端已支持整席停止确认，断线后的主动对账仍待补充。

工作树分开保存改动。模型与当前用户共享 HOME、登录、历史和系统权限，仅用于可信任务。从 Git 原始 blob 按字节恢复基线、写手、测试和审核副本，不执行 .gitattributes 声明的换行或过滤转换。每个席位独立保存 refs/ratten/<lane>。

示例执行器只支持本机可信测试仓，状态目录由控制程序独占。只支持 UTF-8 文件名。普通文件树上限 2000 文件和 16 MiB，拒绝软链、硬链、子模块、嵌套仓库、node_modules 和常见 .env 文件。只读权限和 Node 权限参数不能提供跨用户或网络隔离，也不能识别任意秘密。离线复跑不要使用生产仓库、真实凭据或不可信配置。示例状态保留在输出目录，复核后可清理。

测试在 test/ 下。check 覆盖编译拒绝和摘要，snapshot 覆盖六类 Git 变化，replay 覆盖 16 个并发请求和过期租约，structure 覆盖两种完成顺序、双故障、取消、证据错配与模拟消息重投，cli 通过独立进程运行六个命令。
