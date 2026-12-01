# effort_rejected — native_recording

使用 GitHub Copilot CLI 1.0.117（asuka，2026-12-01）真实录制，退出码 1，4.2 秒，`--model auto --reasoning-effort low --resume <ok_simple 的会话 ID>`，没有模型调用、零消耗。
脱敏：工作目录替换为 `<cwd>`，会话 ID 替换为 `<session-id>`，`/home/<user>/.copilot`、`/home/<user>/.cache/copilot`、`/home/<user>` 分别替换为 `<copilot-home>`、`<cache>`、`<home>`（替身回放时换回），其余逐字保留（含不透明的 `model_call_id`、`previousResponseId`、`reasoningId` 等值）。usage.json 是 `--usage-output-file` 写出的文件，同样脱敏。
事实：stdout 只有 `session.resume`、两行 `commands.changed` 与 `result`（`exitCode: 1`，usage 为会话此前的累计）；原因只在 stderr：`Error: Model "auto" does not support reasoning effort configuration (requested: "low").`；usage.json 照常写出（会话累计，与 ok_simple 相同）。
