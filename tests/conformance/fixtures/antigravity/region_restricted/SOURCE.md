# region_restricted — synthetic_fault

由 `ok_simple` 的 `init` 与 `user_input` 两行加一行手写的失败 `result` 组成（形态同 `auth_failed`/`model_unavailable` 录制：`status: ERROR`、`error` 文本、`finished_reason: "error"`），退出码 1。
`error` 正文逐字取自 Phase 0 历史样本 `fixtures/runners/antigravity/region-blocked.ndjson`（Cezar 记录的 agy 错误文本），即真实出现过的文本，只是行形态是合成的。
必须归为 `region_restricted`（access），不得归为 `auth_failed`（RC-51）。
