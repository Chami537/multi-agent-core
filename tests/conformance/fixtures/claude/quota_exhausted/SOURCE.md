# quota_exhausted

- evidence_class: `synthetic_fault`
- 构造日期：2026-11-30（UTC）
- derived_from: auth_failed 的合成错误信封（第 2、3 行）；错误码取自 2.1.310 二进制中的助手错误枚举（`rate_limit`）；`rate_limit_event` 结构取自二进制中的构造函数。`resetsAt` 按 Anthropic 统一限额响应头的语义取 epoch 秒。

## 内容

init（ok_simple 第 1 行）+ `rate_limit_event`（`status: rejected`、`rateLimitType: five_hour`、`resetsAt: 1796036400`）+ 限额 API 错误。

合成故障只验证桥的映射逻辑与进程管理，不证明原生工具在该故障下的真实输出格式（§16.2）；报告中对应用例的 `evidence` 标为 `synthetic`，取得录制后必须重跑。

## 脱敏

沿用所引录制的脱敏占位符；新增内容不含任何真实标识。
