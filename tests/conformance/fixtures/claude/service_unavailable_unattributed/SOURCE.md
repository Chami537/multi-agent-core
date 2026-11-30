# service_unavailable_unattributed

- evidence_class: `synthetic_fault`
- 构造日期：2026-11-30（UTC）
- derived_from: 历史样本 `fixtures/runners/claude/retry-502.ndjson` 中的原文；auth_failed 的合成错误信封。

## 内容

`server_error`（502），正文只有「502 status code (no body)」文本，无法区分本机网关与上游。

合成故障只验证桥的映射逻辑与进程管理，不证明原生工具在该故障下的真实输出格式（§16.2）；报告中对应用例的 `evidence` 标为 `synthetic`，取得录制后必须重跑。

## 脱敏

沿用所引录制的脱敏占位符；新增内容不含任何真实标识。
