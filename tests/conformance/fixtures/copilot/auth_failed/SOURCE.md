# auth_failed — native_recording

使用 GitHub Copilot CLI 1.0.117（asuka，2026-12-01）真实录制，退出码 1，1.8 秒。`env -i PATH=… HOME=<空目录> LANG=C.UTF-8 HTTPS_PROXY=…`：账号目录中既没有 `.copilot` 也没有 `.config/gh`，环境中没有 `COPILOT_GITHUB_TOKEN`/`GH_TOKEN`/`GITHUB_TOKEN`。
命令：`copilot --output-format json --model auto --auto-tier balance --allow-all --no-auto-update --no-custom-instructions --no-ask-user --disable-builtin-mcps --usage-output-file <dir>/usage.json`，prompt 经管道由 stdin 交付（`printf … | copilot …`，非 TTY 的 stdin 即 prompt 模式）。
事实：stdout 为空（没有 `session.start`，也没有 `result`），不写 usage.json；stderr 一行：`Failed to initialize session: Error: session construction failed: model resolution leaf failed: GenericFailure, Session was not created with authentication info or custom provider`。
同一个空 HOME 下，SDK 服务模式的 `account.getCurrentAuth` 返回 `{}`、`models.list` 返回 `-32603 Not authenticated. Please authenticate first.`（见 `server.logged_out.json`）。副作用：CLI 在空 HOME 下解出约 325 MB 的包缓存到 `$HOME/.cache/copilot`。
