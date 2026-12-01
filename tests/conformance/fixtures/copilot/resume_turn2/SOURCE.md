# resume_turn2 — native_recording

使用 GitHub Copilot CLI 1.0.117（asuka，2026-12-01）真实录制，退出码 0，6.9 秒，用 `--resume <ok_simple 的会话 ID>` 在同一工作目录续接 ok_simple 的会话，本段消耗 14875500 nano-AIU（0.015 AI credits，几乎全部命中缓存）。
命令：`copilot --output-format json --model auto --auto-tier balance --allow-all --no-auto-update --no-custom-instructions --no-ask-user --disable-builtin-mcps --usage-output-file <dir>/usage.json`，prompt 经管道由 stdin 交付（`printf … | copilot …`，非 TTY 的 stdin 即 prompt 模式），另加 `--resume <session-id>`。prompt：`Now reply with exactly the word PONG2 and nothing else.`
脱敏：工作目录替换为 `<cwd>`，会话 ID 替换为 `<session-id>`，`/home/<user>/.copilot`、`/home/<user>/.cache/copilot`、`/home/<user>` 分别替换为 `<copilot-home>`、`<cache>`、`<home>`（替身回放时换回），其余逐字保留（含不透明的 `model_call_id`、`previousResponseId`、`reasoningId` 等值）。usage.json 是 `--usage-output-file` 写出的文件，同样脱敏。
事实：第一行是 `session.resume`（没有 `sessionId` 字段，`result.sessionId` 才给出）；续接时不再有 `session.auto_mode_resolved`，生效模型由 `model.call_start`/`assistant.message` 的 `model` 给出；
**usage.json 与 `result.usage` 都是整个会话的累计**：input 26773 = 13361 + 13412，`premiumRequests` 2，`totalNanoAiu` 182180500 = 167305000 + 14875500。
