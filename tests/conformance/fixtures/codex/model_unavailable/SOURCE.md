# model_unavailable — native_recording

使用 codex-cli 0.162.1（asuka，ChatGPT 登录，2026-12-01）真实录制。
命令：`codex exec --json --ignore-user-config --skip-git-repo-check -m gpt-6-luna ...`，prompt 经 stdin（`-`）。`-m gpt-nonexistent-9-9`；退出码 1。
事实：先有一条非致命 `item.completed`（`type: error`，「Model metadata ... not found」），然后 `error` 与 `turn.failed`；
错误 `message` 本身是一段 JSON：`status: 400`、`error.code: model_not_found`、`error.type: invalid_request_error`。
