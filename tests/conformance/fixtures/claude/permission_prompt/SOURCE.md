# permission_prompt

- evidence_class: `synthetic_fault`
- 构造日期：2026-11-30（UTC）
- derived_from: ok_tools 的信封（第 1、5、6、9、10 行）；`permission_denied` 字段取自二进制中的构造函数。

## 内容

无头模式下工具被权限拒绝：`--permission-prompts none` 使原生工具自动拒绝而不是挂起；含 `system/permission_denied`、`tool_result_meta.permission_decision.decision: "deny"` 与 result 的 `permission_denials`。

合成故障只验证桥的映射逻辑与进程管理，不证明原生工具在该故障下的真实输出格式（§16.2）；报告中对应用例的 `evidence` 标为 `synthetic`，取得录制后必须重跑。

## 脱敏

沿用所引录制的脱敏占位符；新增内容不含任何真实标识。
