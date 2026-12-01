# model_unavailable — native_recording

使用 GitHub Copilot CLI 1.0.117（asuka，2026-12-01）真实录制，退出码 1，3.8 秒，`--model gpt-6-luna --reasoning-effort low`（其余参数同 ok_simple，不带 `--auto-tier`），没有模型调用、零消耗。
该账号（`free_educational_quota`）的 `models.list` 为空，只能用 `auto`：CAPI 目录中 `gpt-6-luna` 的 `policy.state` 为 `enabled`，但 CLI 仍拒绝显式选择它。
脱敏：工作目录替换为 `<cwd>`，会话 ID 替换为 `<session-id>`，`/home/<user>/.copilot`、`/home/<user>/.cache/copilot`、`/home/<user>` 分别替换为 `<copilot-home>`、`<cache>`、`<home>`（替身回放时换回），其余逐字保留（含不透明的 `model_call_id`、`previousResponseId`、`reasoningId` 等值）。usage.json 是 `--usage-output-file` 写出的文件，同样脱敏。
事实：`session.error`（`errorType: "query"`，`message: Execution failed: Model "gpt-6-luna" is not available.`，没有 `statusCode`）之前没有 `user.message`；`result.exitCode` 1；usage.json 照常写出且计数为零（`modelMetrics` 为空）。
