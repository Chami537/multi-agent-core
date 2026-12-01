# quota_local_time_only — synthetic_fault

合成故障（synthetic_fault）：按录制样本的行结构手写，只用来验证映射逻辑，不是原生证据。
文本取自历史实证 `fixtures/runners/codex/usage-limit.ndjson`（app-server 形态）：只有本地钟点「6:18 PM」，没有日期和时区，`resets_at` 必须为 `null`。
exec 形态下的限额行没有录到，这里假设它与其他致命错误一样落在 `error` + `turn.failed` 的 `message` 中。
