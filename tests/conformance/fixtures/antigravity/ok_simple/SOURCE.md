# ok_simple — native_recording

使用 agy 1.5.20（asuka，Google 账号登录，2026-12-01）真实录制，退出码 0，6.6 秒。
命令：`agy --input-format stream-json --output-format stream-json --dangerously-skip-permissions --disable-slash-commands --settings <SETTINGS> --model … [--effort …] [--conversation …]`，prompt 以一行 `{"event":"user","message":{"role":"user","content":"…"}}` 经 stdin 交付。`<SETTINGS>` 为 `{"toolPermission":"always-proceed","agentMode":"auto","artifactReviewPolicy":"always-proceed","allowNonWorkspaceAccess":true,"enableTerminalSandbox":false}`。
本场景录制时传的是带强度后缀的 `--model gemini-4-hydrogen-low`（桥实际传 `--model gemini-4-hydrogen --effort low`，两者解析到同一模型，见 `ok_tools`）；prompt 要求只回复 `pong`。
脱敏：工作目录替换为 `<cwd>`，`conversation_id` 替换为 `<session-id>`（替身回放时换回），其余逐字保留（含 `init.tools` 列表与工具输出中的本地时间戳）。
事实：第一行是 `init`（`conversation_id`、`init.model` 回显 `--model` 参数原文、`permission_mode`）；之后是 `step_update`：`user_input` DONE、
`agent_response` ACTIVE（`text_delta`）与 DONE（最后一段 `text_delta` 为 `"\n"`，带本次模型调用的 `usage`）；最后一行 `result`（`status: SUCCESS`、`response`、`num_turns`、累计 `usage`）。
`usage` 字段：`input_tokens`（不含缓存命中）、`output_tokens`（含 `thinking_tokens`）、`thinking_tokens`、`cache_read_tokens`、`total_tokens = input + output`。
