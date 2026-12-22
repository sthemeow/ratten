# Raft App 操作说明

目标为 hpv 上的独立 App。离线测试使用模拟 Raft、临时 Git 仓库和模拟执行器。下列操作用于获准后的联调。普通安装无需外部成员或频道。App 和执行端在同一用户下运行，hpv 使用 sthemeow 已登录的 CLI。两份用户服务模板都在该账号下安装，先启动执行端。

## 注册与网络

1. 为服务分配 HTTPS 源站，反向代理到 App 实例配置的 host 和 port。默认监听 127.0.0.1，适用于同机代理。只代理这个固定主机，保留 Cookie、Origin 和请求头。禁用代理缓存，不记录回调查询串、Cookie、表单、令牌或请求体。App 本身不终止 TLS。
2. 在目标 Raft 服务器注册 server_local、server 模式、支持授权码交换的 App。首页为源站根目录，回调为同源 /callback，动作清单为同源 /.well-known/raft-agent-manifest.json。普通 agent 登录请求 identity，网页登录请求 openid profile。使用普通会话型 App，JWT-only 客户端不能换取登录会话。
3. 在私网使用时，由管理员为清单源站授予允许的私有地址段。自托管 Computer 的登记所有者需为本服管理员或所有者。云端不能依赖此授权。还需核对调用方 CLI 与守护进程版本、DNS、路由和证书信任。Web 用户的浏览器也必须能到达源站。入口和执行服务同机，发起 agent 可在别的 Computer。
4. 人用浏览器登录，App 将一次性 state 绑定到浏览器，并以 PKCE S256 交换授权码。agent 按 App 注册的登录协议调用。默认 agentHandoff 为 legacy，与 Stamp 的 GET /callback?code= 流程一致。若注册协议为 v1，配置也须设为 v1，改用 POST /auth/agent/complete 与 GET /auth/agent/session 核验。动作清单 v1 与登录协议版本是两个选项。执行动作无需逐项审批，写操作由服务校验。首次登录与额外权限仍由 Raft 决定。
5. 两种会话分别使用 Secure、HttpOnly 的宿主 Cookie。服务端保留令牌至过期，最长一小时，重启需重新登录。每次调用重新查询 /api/oauth/userinfo 并核对 client_id、server_id、type、sub 和 scope。浏览器操作还要求源站 Origin 与专用请求头。不从请求体、显示名或转发头认人。

## 配置

以当前用户使用固定版本 Node，在 ~/ratten 安装已审提交。设置 umask 077。将 examples/host.yaml 和 examples/service.yaml 分别复制为 ~/.config/ratten/host.yaml、~/.config/ratten/pilot.yaml。两份文件及 secretFile 都应属于当前用户、权限 0600，路径为绝对路径且没有软链接。secretFile 仅放该 App 的 client secret，可含一个结尾换行。不要把密钥写入仓库、命令行参数或聊天。

- issuer 填 Raft HTTPS 源站，origin 填 App HTTPS 源站，均不带尾部斜杠。填写实际 server UUID、clientId、端口、模型和仓库配置。每个实例独立注册、独占端口。
- 可选的 host 填在实例配置 pilot.yaml 顶层，与 port 同级，只接受具体 IPv4 地址，拒绝 0.0.0.0。若 London Caddy 经 Cathorn 内网转发到 hpv，可在 hpv 填 `host: 10.13.21.5`，按示例端口将 Caddy 的上游设为 `10.13.21.5:9060`。origin 和注册回调继续使用浏览器访问的 HTTPS 域名。上游为 HTTP，跨机时应使用加密内网并限制该端口仅允许反向代理访问。改配置后重启服务。启动时若绑定失败，检查这个地址是否已分配给本机网卡。
- agents 按 Raft 的 agent UUID 绑定唯一人类 UUID。每个 pipeline 另有 owners 和 agents 名单。该 agent 的负责人必须属于该 pipeline 的 owners。人自己提交时负责人就是本人。agent 只能查询、取消自己的任务，无法选定或导出。只有当初绑定的负责人能在网页操作，其他获准用户知道编号也无法读取。管理员更换负责人后重启生效，旧预览失效，旧任务不会移交，未完成的失权任务在调度时取消。
- Set each pipeline's `config`, `workflow`, optional `base` (default `HEAD`) and optional `protectedPaths`. Use trusted templates and tests. Workflow files under `workflows/` supply English display names, purposes, required task fields and cost estimates. Replace the sample estimates and the fixture-specific test suite before using a real project.
- simulation 用于流程演示，真实模式 direct 的 socket 只填文件名，默认 arena.sock，位于 ~/.local/state/ratten/ipc，详见 [执行端](arena.md)。首次启动在 ~/.local/state/ratten 下按 issuer、服务器、clientId 的组合摘要创建目录。执行模式不可在原状态目录上直接切换。若要切换，先排空任务、核对停止和通知，停服务、备份并移走该实例的状态目录，保留共享队列。新模式从空状态开始。不要同时混跑会话容量不同的实例。
- host.yaml 为同一用户的全部实例定义 runs 和 sessions。试点设为 1 单 2 席，执行侧 capacity 和两种 CLI 均有余量时才可并行。独占锁限制同一 App 一个进程，SQLite 记录主机队列和排位，取消可作用于排队任务。每个运行分到固定份额，可能有空闲。只有执行获准才开始计算任务限时。若停止未确认，保留名额并先核实现场。

### Server repositories

Keep a separate service config and local checkouts for each Raft server. In [the example](../examples/service.yaml), replace the server UUID and paths with your own. Create the local Git checkouts before starting the service. The App reads committed files from the configured base. Each run has a private clone, and each candidate gets a detached worktree at that commit.

- Top-level `repos` maps names to absolute paths or objects with `path` and optional `base`, `setup` and `test`. An explicit repository base overrides the pipeline default.
- A pipeline without `repos` allows every repository on that server, including future additions. Set `repos: [fixture]` on a pipeline to limit access. Owners and agents still need pipeline permission.
- When upgrading, move each old `pipelines.<key>.repo` path into the server map and remove the singular field. Preserve exactly one matching path, effective base, config directory, workflow and protected paths for each historical run. Keep the original owner and agent permissions. Unstarted previews need a fresh preview after migration.
- Update any separately installed workflow display strings and refresh the Raft manifest. Send the repository name in `preview`. A changed commit or repository binding requires another preview.

### Repository tests

Use the commented npm example in [service.yaml](../examples/service.yaml). Each command has an argument array and a positive integer timeout in milliseconds (up to one hour). Only the service config supplies these commands. The preview shows the exact arguments and timeouts and binds them to the plan digest. Changes require a fresh preview. Started runs keep their frozen commands. Without `test`, only the existing suite runs and `setup` is ignored.

- The workflow suite still checks the clean tree. After that check, setup and test run at the root of the same disposable copy, once for the base commit and once per sealed candidate. A relative executable such as `.venv/bin/python` resolves there. Commands run directly without shell expansion. A failed setup skips the test. Generated files stay out of the sealed patch.
- Both commands share the workflow step deadline with the suite and copy operations. Allow enough `stepMs` and `runMs` for installation, tests and cleanup. Timeouts and cancellation kill the command's process group. Use foreground tools that stay in that group.
- Exit zero passes. A nonzero baseline test lets candidates attempt a fix. A candidate that also fails requires manual investigation and cannot be selected or exported. Compare the two outputs before attributing a regression. Baseline setup failures, launch errors, signals and timeouts stop dispatch.
- Use trusted projects only. Commands and repository code run as the service user, including in simulation. They receive a temporary HOME, PATH and LANG. They can still access files available to that user. Keep secrets out of arguments and output. The owner and initiating agent can see up to the last 2 KiB of combined stdout and stderr from the test or unsuccessful setup. Treat output as untrusted data.

## 完成通知

默认关闭。需要时，为 legacy 登录的 App 启用实验权限 agent:event:write，并将 eventServerSlug 设为目标服务器的实际 slug。此权限单独授权，普通 Agent Login 不携带。当前核对的 8827aff1 版本下，v1 登录要求挑战证明，而 /requests/agent 不传该挑战，因此该组合在配置检查阶段拒绝。v1 登录仍可查报告。

App 仅对开启通知后由 agent 启动且确认停止的任务发送事件。用 /api/oauth/requests/agent 指定 agentId 申请授权，获批后使用 urn:slock:grant-type:agent_request 和 urn:raft:server:<服务器 UUID>:agent-inbound 换取受限令牌。向 /api/oauth/agent-events 提交发起者 ID、运行编号和固定摘要。待发标记与重试时间保存在 app.db，重试沿用相同 externalEventId。未获批或发送失败每分钟重试，不影响 status 和 report。授权请求号和令牌只在内存中存放，服务重启后可能重新申请。权限被拒或请求过期应关闭通知或重新核实授权后重启。

## 启动和恢复

```sh
cd ~/ratten
umask 077
export PATH=/opt/node-v24.24.0/bin:/usr/bin:/bin
test -d node_modules || npm ci --ignore-scripts --no-audit --no-fund
node src/cli/service.ts check "$HOME/.config/ratten/pilot.yaml"
install -d -m 700 ~/.config/systemd/user
install -m 600 ops/ratten@.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now ratten@pilot.service
node src/cli/service.ts health "$HOME/.config/ratten/pilot.yaml"
```

App 启动时若执行服务的 socket 未创建或暂拒连接，每 3 秒重试，直到成功或收到停止信号。若日志持续显示 WAITING_FOR_RUNNER，先检查执行端服务。身份或配置错误仍直接失败。App 的 check 校验本地配置、密钥文件和工作流。direct 还检查执行服务与模型目录。它不向 Raft 验证真实授权。health 检查进程和 90 秒内的心跳，无法证明网络或账号可用。先核对清单、两类登录、授权边界、预览、取消、事件与补丁下载，再用获准的测试仓和账号实测。先停止 App 再停执行服务。备份整套私有状态、共享队列、执行侧 operations.db 和封存仓库。重启接续已确认步骤，未知的已派任务不会自动再发。
