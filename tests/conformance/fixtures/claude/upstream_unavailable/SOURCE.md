# upstream_unavailable

- evidence_class: `synthetic_fault`
- 构造日期：2026-11-30（UTC）
- derived_from: auth_failed 的合成错误信封；二进制中的 `overloaded` 错误码。

## 内容

`overloaded`（529，`overloaded_error` 结构化正文），之前有一次 `api_retry`。

合成故障只验证桥的映射逻辑与进程管理，不证明原生工具在该故障下的真实输出格式（§16.2）；报告中对应用例的 `evidence` 标为 `synthetic`，取得录制后必须重跑。

## 脱敏

沿用所引录制的脱敏占位符；新增内容不含任何真实标识。
