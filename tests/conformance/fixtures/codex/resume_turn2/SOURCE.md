# resume_turn2 — native_recording

使用 codex-cli 0.162.1（asuka，ChatGPT 登录，2026-12-01）真实录制。
命令：`codex exec resume --json --ignore-user-config --skip-git-repo-check -m gpt-6-luna -c sandbox_mode="workspace-write" -c model_reasoning_effort="medium" <thread-id> -`；
prompt：用 apply_patch 把 note.txt 改为 bye 再回复 pong2；退出码 0。这是 ok_tools 会话的第三个 turn（中间还有一次 resume）。
脱敏同 ok_simple。
事实：
- resume 进程的 `thread.started.thread_id` 与被恢复的 ID 相同。
- `turn.completed.usage` 是**整个原生会话**的累计：input 140512 = 55964（turn 1）+ 28711（turn 2）+ 55837（本 turn），
  与 rollout 的 `thread_token_usage` 一致；本 turn 的 `turn_token_usage` 只在 rollout 文件里。
- `file_change` 项带 `changes[{path, kind}]`（本例为 `delete` 后 `add`），只覆盖 apply_patch，不覆盖 shell 改动。
- `exec resume` 没有 `-s/--sandbox`；不传 `-c sandbox_mode` 时恢复段落在 `read-only` 沙箱（另一次录制中 apply_patch 被拒，只留 stderr 一行 ERROR，流中无对应 item）。
