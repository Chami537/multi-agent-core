# quota_exhausted — synthetic_fault

由 `ok_simple` 录制的 0–10 行（`session.start` … `model.call_start`）加手写的 `model.call_failure`、`session.error`、`assistant.idle` 与 `result`（`exitCode: 1`）组成，不写 usage.json。
derived_from：`session.error` 的字段（`errorType: "quota"`、`errorCode`、`statusCode`、`url`）取自 copilot 1.0.117 自带的 `schemas/session-events.schema.json`；正文模仿 `copilot help billing` 所述「额度用尽时模型调用以服务的额度消息与链接失败，直到重置」，带 UTC 时间戳，`resets_at` 应为 2027-01-01T00:00:00.000Z。真实文本没有录到（真实账号上无法安全触发）。
