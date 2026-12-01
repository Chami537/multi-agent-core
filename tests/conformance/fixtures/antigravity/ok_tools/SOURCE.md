# ok_tools — native_recording

使用 agy 1.5.20（asuka，2026-12-01）真实录制，退出码 0，18.1 秒，`--model gemini-4-hydrogen --effort low`。
命令：`agy --input-format stream-json --output-format stream-json --dangerously-skip-permissions --disable-slash-commands --settings <SETTINGS> --model … [--effort …] [--conversation …]`，prompt 以一行 `{"event":"user","message":{"role":"user","content":"…"}}` 经 stdin 交付。`<SETTINGS>` 为 `{"toolPermission":"always-proceed","agentMode":"auto","artifactReviewPolicy":"always-proceed","allowNonWorkspaceAccess":true,"enableTerminalSandbox":false}`。
prompt 要求依次：运行失败的 `cat does-not-exist.txt`、运行 `echo tool-ok`、写 note.txt（内容 hello）、用文件查看工具读回 note.txt。
脱敏：工作目录替换为 `<cwd>`，`conversation_id` 替换为 `<session-id>`（替身回放时换回），其余逐字保留（含 `init.tools` 列表与工具输出中的本地时间戳）。
事实：工具以 `step_type: tool` 的 ACTIVE（`tool_name`、`tool_info.parameters`）/ DONE（加 `tool_info.output`、`duration_seconds`）成对出现，`step_index` 即调用标识；
`run_command` 的参数是 `CommandLine`，输出以 `Command exited with code N.` 给出退出码（失败的 cat 为 1，step 仍是 DONE）；`write_file` 的 DONE 没有 `output`，`read_file` 的输出只是「1 lines, 6 bytes」摘要。
每次模型调用是一个 `agent_response` 步骤，只有 DONE 带 `usage`；本轮 5 次调用，`result.usage` 恰为五者之和（input 10031+2323+2210+2229+2207=19000，cache_read 0+7982+8256+8417+8597=33252）。
`init.model` 为 `gemini-4-hydrogen`：回显的是 `--model` 参数原文，不是生效模型。
