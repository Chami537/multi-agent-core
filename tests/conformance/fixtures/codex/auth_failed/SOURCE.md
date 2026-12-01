# auth_failed — native_recording

使用 codex-cli 0.162.1（asuka，ChatGPT 登录，2026-12-01）真实录制。
命令：`CODEX_HOME=<空目录>` 下运行 `codex exec --json --ignore-user-config --skip-git-repo-check -m gpt-6-luna ...`，prompt 经 stdin（`-`）。；退出码 1，耗时约 20 秒（原生先重试）。
事实：WebSocket 与 HTTPS 各重试 5 次，每次一条 `error`（`Reconnecting... n/5 (unexpected status 401 Unauthorized: ...)`），
中间一条 `item.completed`（`type: error`，回退到 HTTPS）；最后 `error` 与 `turn.failed`，文本为 `unexpected status 401 Unauthorized: ...`，
没有结构化错误码。同一目录下 `codex login status` 在 stderr 输出 `Not logged in`，退出码 1。
