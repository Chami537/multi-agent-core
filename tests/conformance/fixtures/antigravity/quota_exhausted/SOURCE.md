# quota_exhausted — synthetic_fault

由 `ok_simple` 的 `init` 与 `user_input` 两行加一行手写的失败 `result` 组成（形态同 `auth_failed`/`model_unavailable` 录制：`status: ERROR`、`error` 文本、`finished_reason: "error"`），退出码 1。
`error` 采用 Google API 的 `STATUS (code N): message` 形态（历史样本中地区错误的形态），正文 `You have exhausted your quota on this model.` 取自 agy 1.5.20 二进制中的字符串与其更新日志；没有真实录到。
文本不含可确定 UTC 时刻的信息：`resets_at` 必须为 `null`（RC-19）。真实限额状态可由不计费的 `-p /usage` 查询（各窗口带 `reset_time`），桥目前不用它补全重置时间。
