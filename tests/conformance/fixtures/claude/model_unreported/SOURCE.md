# model_unreported

- evidence_class: `synthetic_fault`
- 构造日期：2026-11-30（UTC）
- derived_from: ok_simple。

## 内容

ok_simple 去掉 init.model、message.model、`modelUsage`、`model_usage_since_last_result`。

合成故障只验证桥的映射逻辑与进程管理，不证明原生工具在该故障下的真实输出格式（§16.2）；报告中对应用例的 `evidence` 标为 `synthetic`，取得录制后必须重跑。

## 脱敏

沿用所引录制的脱敏占位符；新增内容不含任何真实标识。
