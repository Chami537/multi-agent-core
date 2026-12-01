# ok_tools — native_recording

使用 codex-cli 0.162.1（asuka，ChatGPT 登录，2026-12-01）真实录制。
命令：`codex exec --json --ignore-user-config --skip-git-repo-check -m gpt-6-luna ...`，prompt 经 stdin（`-`）。`-s workspace-write`（不传强度）；prompt 要求先运行失败的 `cat does-not-exist.txt`、再 `echo tool-ok`、再写 note.txt；退出码 0。
脱敏同 ok_simple。
事实：命令以 `item.started`/`item.completed`（`command_execution`）成对出现，`status` 为 `completed`/`failed`，带 `exit_code` 与 `aggregated_output`。
同一 turn 内有 4 次模型调用（rollout 中 4 条 `token_usage_record`，input 13849+13968+14035+14112=55964），
`turn.completed.usage.input_tokens` 正是它们之和；exec 流不暴露单次调用。
