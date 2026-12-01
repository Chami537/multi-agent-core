# resume_turn2 — native_recording

使用 agy 1.5.20（asuka，2026-12-01）真实录制，退出码 0，18.4 秒：对 `ok_tools` 的会话（同一 `<session-id>`）用 `--conversation <id>` 续接，`--model gemini-4-hydrogen --effort low`。
命令：`agy --input-format stream-json --output-format stream-json --dangerously-skip-permissions --disable-slash-commands --settings <SETTINGS> --model … [--effort …] [--conversation …]`，prompt 以一行 `{"event":"user","message":{"role":"user","content":"…"}}` 经 stdin 交付。`<SETTINGS>` 为 `{"toolPermission":"always-proceed","agentMode":"auto","artifactReviewPolicy":"always-proceed","allowNonWorkspaceAccess":true,"enableTerminalSandbox":false}`。
prompt 要求向 note.txt 追加一行 world 并回复全文。
脱敏：工作目录替换为 `<cwd>`，`conversation_id` 替换为 `<session-id>`（替身回放时换回），其余逐字保留（含 `init.tools` 列表与工具输出中的本地时间戳）。
事实：`init.conversation_id` 与 `--conversation` 相同；续接段的 `step_index` 接着上一段编号（从 10 开始），先有一个无正文的 `system_message` DONE。
`result.num_turns` 为 2、`result.usage` 是整个原生会话的累计：input 25777 = 19000（ok_tools）+ 2321 + 2247 + 2209，cache_read 60259 = 33252 + 8755 + 9027 + 9225，output 664 = 441 + 115 + 63 + 45，
即本段 = 累计 − 上一段回执，与本段各步骤 `usage` 之和一致。`duration_seconds` 同样是跨段累计（56 秒）。
另一次探查中（未入库），续接段把上一段最后两个步骤（`user_input`、`system_message`）的 DONE 行各重复输出了一次：同一 `step_index` 的 DONE 可能重复出现。
