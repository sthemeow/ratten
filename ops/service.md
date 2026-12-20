# Orcaft 在 hpv 运行外部成员

`health` 只读本地，`check` 在真实模式下还会探测本机执行服务。`start` 会以指定外部成员连接 Raft、读取收件箱、回帖、上传附件和上报状态。仅在获准联调后启动。默认示例的执行器为 FakeOrca，只用于可信测试仓库，所有服务回帖带 Simulation，不能据此判断实现质量。模拟模式不调用 Orca 或模型，两种模式都不推送代码。

## 一台机器，多份实例

hpv 上所有实例由同一个无特权 Linux 用户 `racer` 运行，共用一份代码和主机限额。每个实例有自己的成员、登录文件、策略和私聊名单。实例名用于找到文件。状态目录与锁按 Raft 服务器和成员的完整 ID 派生，换实例名无法绕过锁。该锁不跨机器或不同 Linux 账号。同一成员不能在别处再开消费者。主机限额覆盖通过这一服务启动的所有实例，单独的演示和离线 CLI 不接共享队列。

| 位置 | 用途 |
| --- | --- |
| `~/orcaft` | 经审阅的代码及锁定依赖。hpv 使用 `/opt/node-v24.24.0/bin/node` 和系统 Git |
| `~/.config/orcaft/host.yaml` | 全部实例共用 [主机限额](../examples/host.yaml) |
| `~/.config/orcaft/arena-a.yaml` | [实例配置](../examples/service.yaml)。填写实际 HTTPS origin，不带尾斜杠、路径、用户名或查询串 |
| `~/.config/orcaft/arena-a.policy.yaml` | 参照 [策略样例](../examples/raft.yaml) 填写 server、self、handle、会话实际 UUID、目标、发起人、负责人和仓库。repo 与 config 都改为绝对路径 |
| `~/.config/orcaft/profile-a/credential.json` | 此成员浏览器授权的登录信息，文件权限 0600 |
| `~/.local/state/orcaft` | 队列、身份锁、按身份分开的数据库、封存文件和健康记录。目录 0700，使用本机文件系统 |

配置由 root 或服务用户拥有，禁止组和其他人写入。替换策略时用同目录原子改名，运行中会重新检查白名单。修改身份、登录、服务或主机配置需重启。主机限额变更前先让队列排空并停止所有实例。已有任务时，限额不匹配会拒绝启动。

## 绑定私聊

保持 `channelsEnabled: false`（省略也会关闭频道入口）。每个 `rooms` 条目只对应一个成员与 Racer 的直接私聊。使用 [示例](../examples/raft.yaml) 中的两个条目分别配置发起 agent 和人类负责人。不要沿用旧版频道配置中的 ID。

1. 从可信的 Raft 管理记录或双方建立私聊后服务端提供的原始字段取得完整 UUID。对照 `channel_id` 填写 `rooms[].id`，对照 `sender_id` 与 `sender_type` 填写唯一的 `senders` 项。不要从正文、昵称或短编号推算。这里的 ID 分别指私聊和账号。
2. `target` 使用 Racer 看到的私聊目标，例如 `dm:@Owner`。重名时严格照用目标中的 `~human` 或 `~agent` 后缀。每一项只允许一个 `pickers` 值。人的值必须是本人 UUID，agent 的值必须是另一个已配置的人类条目的账号 UUID。两人都必须有对应仓库权限。缺失、重复或跨类型绑定会导致策略检查失败。
3. 联调前逐项核对目标与 ID。SDK 的 resolve-channel 只返回会话 UUID，首次配置的账号与会话对应关系由管理员核准。服务按实际发件人 ID、类型、目标及会话 UUID 判断发起权限，提前验证负责人目标，投递时复验目标和权限。发送按名字寻址，最后一次解析与实际发帖之间仍有时间差。变更名字前先排空并停服。
4. 用获准的测试仓，分别检查人自己发起、agent 发起和另一个人只知道任务编号的情况。人自己发起时只收到一份完成报告。agent 发起时，两份报告独立投递，双方各有自己的附件和已读位置。确认和补丁只发给负责人。具体文字命令见 [私聊用法](../README.md#在私聊中使用-racer)。

## 准备和检查

在服务用户的私有终端操作。示例约定代码位于 `~/orcaft`。用锁文件安装并验证代码，创建实例所需目录。不要覆盖已有配置。

```sh
umask 077
export PATH=/opt/node-v24.24.0/bin:/usr/bin:/bin
cd ~/orcaft
npm ci --ignore-scripts --no-audit --no-fund
npm run check
install -d -m 700 ~/.config/orcaft ~/.config/systemd/user
```

按上表配置文件。外部成员先在管理界面创建，直接使用私聊。浏览器授权需要支持 login start 和 wait 的独立 Raft CLI。把下方两个占位符换成实际值，按终端提示在网页确认，再在原终端执行它给出的 wait 命令。设备码、密钥和登录文件均留在该用户环境内。

```sh
raft agent login start --server '<HTTPS-origin>' --agent '<member-UUID>' --profile-dir "$HOME/.config/orcaft/profile-a"
```

SDK 0.42.0 接受显式 credential 或自定义凭据存储。服务按 identity.profileDir 读取浏览器生成的 credential.json，核对 serverUrl、agentId 及存在的 serverId。另一种方式是改为单一字段 identity.credentialFile，指向只含一行密钥的独立文件。两种文件都必须为当前用户所有、0600、单硬链接、无符号链接，不能使用环境变量或默认登录兜底。服务启动时及每次收件前通过 SDK 核对真实外部身份。轮换凭据后重启服务。

`executor.mode` 必须显式选 simulation 或 orca。真实配置和两侧的启动顺序见 [席位操作说明](arena.md)。

```sh
node src/cli/service.ts check ~/.config/orcaft/arena-a.yaml
```

本地检查验证配置格式和登录文件。它无法证明目标仓可用、成员有权限或网络畅通。首次联调须用小型临时仓验证收单、撤权及回帖。

## 启停与恢复

以下操作会实际启动服务。也可以在前台用 `node src/cli/service.ts start ~/.config/orcaft/arena-a.yaml`，两种启动方式只选一种。

```sh
install -m 600 ops/orcaft@.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now orcaft@arena-a.service
systemctl --user status orcaft@arena-a.service
node src/cli/service.ts health ~/.config/orcaft/arena-a.yaml
```

第二个成员使用独立的 arena-b.yaml、策略、登录文件和私聊名单，复用同一模板。无人登录时需要用户级服务管理器持续运行。健康检查只在最近 90 秒内有正常收件或模型等待心跳且进程仍存在时返回 0。空闲时每 30 秒补读，等待模型期间每 30 秒刷新心跳。查看服务状态、网络与身份授权后再判断。错误输出仅含固定枚举。停止并取消开机启动用 `systemctl --user disable --now orcaft@arena-a.service`。停止时等待当前批次收尾，重启后按收件和执行记录恢复。备份或恢复须停掉所有实例，一起保管整个私有状态目录和对应配置，不可单独回退一个数据库。

## 排队规则

默认同时运行两个任务、四路模型会话。队列按进入共享 SQLite 的顺序分配名额。有效任务数取 runs 和 sessions 的较小值，会话名额均分，余数分给靠前的槽位。默认每个任务最多两路，即使另一个槽位空闲也不借用。每个任务还受工作流 parallel 限制。不同任务的模型等待可以重叠，本地 Git、测试和收单仍在单一进程内顺序处理。一个批次全部收尾后进入下批。

- 收到 `queued position=1` 表示排在等待队列首位。status 可查当前排位，cancel 能取消排队中的任务，执行限时从首次获准领取步骤开始。
- 活动任务等待模型时仍会补读取消消息。关停或掉线不会释放未核实的模型容量。未确认停止的任务保留名额，直至引擎拿到停止回执。离线模拟没有真实 Orca 对账功能。
- 实例离线时其已分配的名额继续保留，可能影响后续排队。先恢复原身份和状态目录，核实任务与停止记录，不能靠删库、跳过已读或重发任务恢复。
