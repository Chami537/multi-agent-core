# rate_limited — synthetic_fault

由 `ok_simple` 的 `init` 与 `user_input` 两行加一行手写的失败 `result` 组成（形态同 `auth_failed`/`model_unavailable` 录制：`status: ERROR`、`error` 文本、`finished_reason: "error"`），退出码 1。
正文是 Gemini API 对 429 的通用说法（不在 agy 录制中出现过）。不含等待时长：`retry_after_s` 必须为 `null`（RC-20）。
