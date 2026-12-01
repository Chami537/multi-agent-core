# resume_unknown — native_recording

使用 GitHub Copilot CLI 1.0.117（asuka，2026-12-01）真实录制，退出码 1，`--resume 0f000000-0000-4000-8000-0000000000aa`（不存在的会话），零消耗。
事实：stdout 为空，不写 usage.json；stderr 为 `Error: No session, task, or name matched '0f000000-…'.` 及用法提示。`--resume` 找不到会话时失败，不会悄悄新建会话（`--session-id` 则是「有则续接、无则新建」）。
