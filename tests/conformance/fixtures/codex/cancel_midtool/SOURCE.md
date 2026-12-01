# cancel_midtool — native_recording（终止时序由替身复现）

使用 codex-cli 0.162.1（asuka，ChatGPT 登录，2026-12-01）真实录制。
命令：`codex exec --json --ignore-user-config --skip-git-repo-check -m gpt-6-luna ...`，prompt 经 stdin（`-`）。`-c model_reasoning_effort="low" -s danger-full-access -c approval_policy="never"`；prompt 要求运行 `sleep 30`。
`command_execution` 开始后向 `codex`（npm 包装进程）发 SIGTERM：包装进程把信号转发给原生二进制，0.10 秒内**以退出码 0** 退出，
不再输出任何行（没有 `turn.completed`/`turn.failed`），也就没有用量。`sleep 30` 由原生以独立会话运行（sid = 自身 pid），
随原生退出一起结束；原生同时拉起的 `codex-code-mode-host` 与插件 MCP 服务也一起结束。
