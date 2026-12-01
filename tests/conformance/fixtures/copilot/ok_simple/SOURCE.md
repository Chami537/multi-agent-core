# ok_simple — native_recording

使用 GitHub Copilot CLI 1.0.117（asuka，账号套餐 `free_educational_quota`，2026-12-01）真实录制，退出码 0，7.1 秒，消耗 167305000 nano-AIU（0.167 AI credits）。
命令：`copilot --output-format json --model auto --auto-tier balance --allow-all --no-auto-update --no-custom-instructions --no-ask-user --disable-builtin-mcps --usage-output-file <dir>/usage.json`，prompt 经管道由 stdin 交付（`printf … | copilot …`，非 TTY 的 stdin 即 prompt 模式）。prompt：`Reply with exactly the word PONG and nothing else.`
脱敏：工作目录替换为 `<cwd>`，会话 ID 替换为 `<session-id>`，`/home/<user>/.copilot`、`/home/<user>/.cache/copilot`、`/home/<user>` 分别替换为 `<copilot-home>`、`<cache>`、`<home>`（替身回放时换回），其余逐字保留（含不透明的 `model_call_id`、`previousResponseId`、`reasoningId` 等值）。usage.json 是 `--usage-output-file` 写出的文件，同样脱敏。
事实：第一行是 `session.start`（`sessionId`、`selectedModel: "auto"`、`autoTier: "balance"`），`session.auto_mode_resolved.chosenModel` 给出路由选中的模型 `gpt-6-luna`；
`assistant.message_delta` 逐段输出正文，`assistant.message`（`model: "gpt-6-luna"`）给出完整正文；`session.usage_checkpoint` 只有 `totalNanoAiu`、`totalPremiumRequests` 与缓存状态（其中 `promptCacheBreakState[].models[].reasoning_effort` 为 `medium`），没有 token 计数；
最后一行 `result`（不在 session-events schema 中）给出 `exitCode` 与 `usage.premiumRequests`。JSON 流中没有 `assistant.usage`：token 计数只在 usage.json（`modelMetrics.gpt-6-luna.usage`：input 13361，其中 cache_write 13358；output 6）。
