# ok_tools — native_recording

使用 GitHub Copilot CLI 1.0.117（asuka，2026-12-01）真实录制，退出码 0，11.2 秒，消耗 111905500 nano-AIU（0.112 AI credits），新会话 ID 由 `--session-id 11111111-2222-4333-8444-555555555555` 预先指定（录制证明该参数为新会话设定 ID）。
命令：`copilot --output-format json --model auto --auto-tier balance --allow-all --no-auto-update --no-custom-instructions --no-ask-user --disable-builtin-mcps --usage-output-file <dir>/usage.json`，prompt 经管道由 stdin 交付（`printf … | copilot …`，非 TTY 的 stdin 即 prompt 模式），另加 `--session-id`。prompt 要求依次：运行预期失败的 `ls missing_dir_xyz`、创建内容为 hello 的 note.txt、读回 note.txt，然后回复 DONE。
脱敏：工作目录替换为 `<cwd>`，会话 ID 替换为 `<session-id>`，`/home/<user>/.copilot`、`/home/<user>/.cache/copilot`、`/home/<user>` 分别替换为 `<copilot-home>`、`<cache>`、`<home>`（替身回放时换回），其余逐字保留（含不透明的 `model_call_id`、`previousResponseId`、`reasoningId` 等值）。usage.json 是 `--usage-output-file` 写出的文件，同样脱敏。
事实：四次模型调用（`assistant.turn_start` 0–3），三次 `bash` 工具调用以 `tool.execution_start`/`tool.execution_complete` 成对出现，`toolCallId` 关联；失败的 `ls` 为 `success: true`、`shellExecution.exitCode: 2`（退出码只在这里与输出尾部的 `<shellId: 0 completed with exit code 2>`）；
`tool.shell_output`（ephemeral）逐段给出输出；usage.json：`requests.count` 4，input 54002（含 cache_read 49373、cache_write 4617），output 94。
