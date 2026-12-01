# auth_failed — native_recording

使用 agy 1.5.20（asuka，2026-12-01）真实录制：`HOME` 指向一个空目录（没有 `.gemini/antigravity-cli` 凭证），退出码 1，0.96 秒。
命令：`agy --input-format stream-json --output-format stream-json --dangerously-skip-permissions --disable-slash-commands --settings <SETTINGS> --model … [--effort …] [--conversation …]`，prompt 以一行 `{"event":"user","message":{"role":"user","content":"…"}}` 经 stdin 交付。`<SETTINGS>` 为 `{"toolPermission":"always-proceed","agentMode":"auto","artifactReviewPolicy":"always-proceed","allowNonWorkspaceAccess":true,"enableTerminalSandbox":false}`。
事实：stdin 是管道时立即失败，stdout 只有一行 `result`（`status: ERROR`、`error: "authentication failed or timed out"`、`conversation_id: ""`、全零 `usage`、`finished_reason: "error"`），
没有 `init`；stderr 为 `Error: authentication required. Run 'agy' to log in, then retry.` 与 `error: authentication failed or timed out`。
对照：stdin 为 `/dev/null` 的文本 print 模式会在 stderr 打印 OAuth 登录 URL 并等待授权码最多 60 秒；桥总是经管道交付 prompt，不会进入这种等待。
