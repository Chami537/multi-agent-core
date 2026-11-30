# quota_local_time_only

- evidence_class: `synthetic_fault`
- 构造日期：2026-11-30（UTC）
- derived_from: auth_failed 的合成错误信封；措辞参照二进制中的 "hit your limit" 文案与历史样本中 Codex 的「6:18 PM」形态。

## 内容

限额文本只给本地钟点（"resets 6:18pm (Asia/Shanghai)"），没有日期，也没有结构化重置时间。

合成故障只验证桥的映射逻辑与进程管理，不证明原生工具在该故障下的真实输出格式（§16.2）；报告中对应用例的 `evidence` 标为 `synthetic`，取得录制后必须重跑。

## 脱敏

沿用所引录制的脱敏占位符；新增内容不含任何真实标识。
