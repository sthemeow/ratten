# 在 Git worktree 里调用本地 CLI

App 和执行服务都用当前用户的 systemd 用户服务运行。两者通过 `~/.local/state/ratten/ipc/arena.sock` 通信，目录权限 0700，socket 权限 0600。执行服务直接调用当前用户已经登录的 Claude Code 和 Codex。**模型与个人终端共用 HOME、订阅额度和会话历史，能以当前用户的权限操作文件。** Git worktree 将不同候选的代码改动分开，不能限制程序访问其他目录。只接可信仓库和任务。

## 配置和启动

在 hpv 上使用 sthemeow 登录，先进入已安装依赖的 `~/ratten`。两个服务都使用 Node 24。首次配置可运行以下命令。

```sh
cd ~/ratten
export PATH=/opt/node-v24.24.0/bin:$HOME/.local/bin:/usr/bin:/bin
umask 077
install -d -m 700 ~/.config/ratten ~/.config/systemd/user
install -m 600 examples/arena.yaml ~/.config/ratten/arena.yaml
```

将 arena.yaml 的 actors 换成本地订阅可用的型号。将工作流目录 models.yaml 中 alpha 和 beta 的值换成相同的完整对象，家族和推理强度也须一致。每个席位只需 name 和 agent，cli 默认是 `~/.local/bin/claude` 或 `~/.local/bin/codex`，也可填绝对路径或以 `~/` 开头的路径。程序和登录都沿用本机现有安装。

如需在线验证，在执行服务停止时手动运行以下命令。**每席会消耗一次订阅请求**，使用该 CLI 配置的第一个模型，限时 90 秒，校验回复、会话和型号。遇错停止。

```sh
node src/cli/arena.ts check ~/.config/ratten/arena.yaml --online
```

安装并启动执行服务。正常启动只采集 CLI 版本，登录状态显示 unchecked，不发模型请求。版本变化不阻止启动，无法识别的版本记为 unknown。每次派工重新读取版本并写入报告。

```sh
install -m 600 ops/ratten-arena.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now ratten-arena.service
journalctl --user -u ratten-arena.service -n 10
```

按 [App 操作说明](service.md) 配置并启动 App，实例配置使用以下执行器。

```yaml
executor:
  mode: direct
  socket: arena.sock
```

示例允许同时运行 1 单、2 席。执行服务从可用内存中扣除 reserveMiB，按 extraPerSeatMiB 估算每席所需内存，向下取整并受配置的席位数限制。运行时内存余量不足或对应 CLI 忙时排队。此估算不强制限额。单步默认 10 分钟，整单默认 45 分钟。升级前先排空任务，先停 App 再停执行服务。两端使用同一版代码，备份时保留状态目录中的 operations.db 和封存仓库。

## 执行和验收

- 每单从冻结基线建立本地仓库，每个写手在 `~/.local/state/ratten/work/<运行编号>/writer-<候选名>` 下使用独立的 detached worktree。原仓库不增加工作树或切换分支。工作树随运行状态保留，包含源码和可能的构建产物。
- 直接执行 `claude -p` 或 `codex exec`，任务通过标准输入传递。Claude 写手默认可使用 Read、Glob、Grep、Edit、Write、Bash，可在工作流的 tools.claudeWriter 调整。审核用 plan 模式和 Read、Glob、Grep。Codex 写手用 workspace-write，审核用 read-only。取消时停止该次 CLI 的进程组。
- 写手停止后封存全部基线文件的现状和 Git 可见的新文件，排除未跟踪的 node_modules。测试和审核分别从封存结果还原副本，审核者从相对路径 `.ratten/review.patch` 读取补丁。对审核格式的修复复用原 CLI 会话。
- Claude 从 message.model 取型号。Codex 用 thread ID 对应本地会话记录的 turn_context.model，并记录命令行报告的换型。型号缺失、切换或不符的候选不得入选。报告按 CLI 返回值展示用量，缺失的费用显示未知。额度用尽记为 no_quota。
- tools.stdoutBytes 默认 16 MiB，可设为 65536 至 33554432 字节，超限中止本轮。排错查看用户服务日志和 ratten.db 的 cli.exit 回执，只记录退出码及标准错误末尾 16 KiB 中的脱敏诊断。
