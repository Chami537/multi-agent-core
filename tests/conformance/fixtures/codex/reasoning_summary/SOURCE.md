# reasoning_summary — native_recording

使用 codex-cli 0.162.1（asuka，ChatGPT 登录，2026-12-01）真实录制。
命令：`codex exec --json --ignore-user-config --skip-git-repo-check -m gpt-6-luna ...`，prompt 经 stdin（`-`）。`-c model_reasoning_effort="medium" -c model_reasoning_summary="detailed" -c sandbox_mode="workspace-write"`。
事实：只有配置了推理摘要时才出现 `item.completed`（`type: reasoning`，`text` 为摘要）；目录中这些模型的 `default_reasoning_summary` 都是 `none`，
桥不传这个配置，所以正常运行没有 reasoning 项。`usage.reasoning_output_tokens` 为 18。
