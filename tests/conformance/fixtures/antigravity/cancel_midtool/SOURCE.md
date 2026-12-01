# cancel_midtool — native_recording（终止时序由替身复现）

使用 agy 1.5.20（asuka，2026-12-01）真实录制，`--model gemini-4-hydrogen --effort low`，prompt 要求运行 `sleep 45 && echo slept`。
命令：`agy --input-format stream-json --output-format stream-json --dangerously-skip-permissions --disable-slash-commands --settings <SETTINGS> --model … [--effort …] [--conversation …]`，prompt 以一行 `{"event":"user","message":{"role":"user","content":"…"}}` 经 stdin 交付。`<SETTINGS>` 为 `{"toolPermission":"always-proceed","agentMode":"auto","artifactReviewPolicy":"always-proceed","allowNonWorkspaceAccess":true,"enableTerminalSandbox":false}`。
脱敏：工作目录替换为 `<cwd>`，`conversation_id` 替换为 `<session-id>`（替身回放时换回），其余逐字保留（含 `init.tools` 列表与工具输出中的本地时间戳）。
`run_command` 的 ACTIVE 行出现约 2 秒后向 agy 发 SIGTERM：agy 0.71 秒内**以退出码 1** 退出，退出前写出最后一行 `result`：
`status: ERROR`、`error: "interrupted"`、`finished_reason: "interrupted"`，带已发生调用的累计 `usage`；stderr 为 `error: interrupted`。
工具命令由 agy 以独立会话运行（`bash -c "sleep 45 && echo slept"`，pgid = sid = 自身 pid），随 agy 退出一起结束，没有遗留进程；没有观察到其他子进程（无语言服务进程）。
script.json 让替身在 SIGTERM 时回放最后一行并以 1 退出。
