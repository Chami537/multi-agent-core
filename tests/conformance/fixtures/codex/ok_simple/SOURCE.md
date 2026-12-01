# ok_simple — native_recording

使用 codex-cli 0.162.1（asuka，ChatGPT 登录，2026-12-01）真实录制。
命令：`codex exec --json --ignore-user-config --skip-git-repo-check -m gpt-6-luna ...`，prompt 经 stdin（`-`）。`-c model_reasoning_effort="low" -s workspace-write`；prompt：`Reply with exactly the word: pong`；退出码 0。
脱敏：thread_id → `<session-id>`，工作目录 → `<cwd>`；stderr 去掉录制账号的连接器 OAuth 报错（`rmcp::`）。
事实：`exec --json` 流中没有模型名和强度；`turn.completed.usage` 是一次 turn 的累计（这里只有一次模型调用）。
