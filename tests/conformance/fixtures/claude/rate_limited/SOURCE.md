# rate_limited

- evidence_class: `synthetic_fault`
- 构造日期：2026-11-30（UTC）
- derived_from: auth_failed 的合成错误信封；`api_retry` 字段取自二进制中的构造函数；429 正文为 Anthropic API 的 `rate_limit_error` 结构。

## 内容

一次 `system/api_retry`（429，`retry_delay_ms: 30000`）后以 `rate_limit` 错误结束，没有 rejected 的 `rate_limit_event`。

合成故障只验证桥的映射逻辑与进程管理，不证明原生工具在该故障下的真实输出格式（§16.2）；报告中对应用例的 `evidence` 标为 `synthetic`，取得录制后必须重跑。

## 脱敏

沿用所引录制的脱敏占位符；新增内容不含任何真实标识。
