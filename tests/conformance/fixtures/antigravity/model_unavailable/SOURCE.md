# model_unavailable — native_recording

使用 agy 1.5.20（asuka，2026-12-01）真实录制：`--model gemini-9-nonexistent`，退出码 1，4.3 秒（等待远端模型目录）。
命令：`agy --input-format stream-json --output-format stream-json --dangerously-skip-permissions --disable-slash-commands --settings <SETTINGS> --model … [--effort …] [--conversation …]`，prompt 以一行 `{"event":"user","message":{"role":"user","content":"…"}}` 经 stdin 交付。`<SETTINGS>` 为 `{"toolPermission":"always-proceed","agentMode":"auto","artifactReviewPolicy":"always-proceed","allowNonWorkspaceAccess":true,"enableTerminalSandbox":false}`。
事实：模型选择在本地对照账号的模型目录完成，失败时不发 `init`、不建会话，只有一行 `result`：
`error` 为 `invalid model selection (--model "gemini-9-nonexistent" --effort ""): model gemini-9-nonexistent is not recognized as a known model or custom model in settings` 加可用模型列表。
同类本地拒绝（另经 `-p /model` 核实，未入库）：带后缀的模型与不一致的 `--effort`（`… conflicts with --effort=high`）、家族不支持的强度（`gemini-4-hydrogen has no "max" effort (available: low, medium, high, xhigh)`）。
