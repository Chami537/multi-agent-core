# cancel_midtool — native_recording（终止时序由替身复现）

使用 GitHub Copilot CLI 1.0.117（asuka，2026-12-01）真实录制，消耗 67733500 nano-AIU（0.068 AI credits）。prompt 要求运行 `sleep 31` 后回复 DONE。
命令：`copilot --output-format json --model auto --auto-tier balance --allow-all --no-auto-update --no-custom-instructions --no-ask-user --disable-builtin-mcps --usage-output-file <dir>/usage.json`，prompt 经管道由 stdin 交付（`printf … | copilot …`，非 TTY 的 stdin 即 prompt 模式）。录制器在第一行 `tool.execution_start` 之后 1.5 秒向 copilot 发 SIGTERM。
脱敏：工作目录替换为 `<cwd>`，会话 ID 替换为 `<session-id>`，`/home/<user>/.copilot`、`/home/<user>/.cache/copilot`、`/home/<user>` 分别替换为 `<copilot-home>`、`<cache>`、`<home>`（替身回放时换回），其余逐字保留（含不透明的 `model_call_id`、`previousResponseId`、`reasoningId` 等值）。usage.json 是 `--usage-output-file` 写出的文件，同样脱敏。
事实：copilot 14 毫秒内写出 `abort`（`reason: "user_initiated"`）、`agent.interrupted`、`assistant.turn_end`、`session.usage_checkpoint`、`assistant.idle`（`aborted: true`）与 `result`（`exitCode: 143`），0.67 秒后**以退出码 143** 退出；
被中断的 `bash` 调用没有 `tool.execution_complete`；usage.json 照常写出（本段已完成的一次调用）；退出后没有遗留 `sleep` 进程。
script.json 让替身回放 SIGTERM 之前的 0–40 行后挂起，收到 SIGTERM 时回放 41 行之后的部分、写 usage.json 并以 143 退出。
