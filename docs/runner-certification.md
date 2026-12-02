# Runner 实时认证记录（2026-12-02）

本记录汇总 2026-12-02 的真实 runner 实时 smoke 认证结果，基线为 `main` = `776b28d`。

| Runner | 结果 | 时长 | RC 覆盖 |
|---|---|---:|---|
| Claude | 通过 | 2.6s | RC-44、RC-45、RC-46 |
| Codex | 通过 | 13.3s | RC-44、RC-45、RC-46 |
| AGY（Antigravity） | 通过 | 38.3s | RC-44、RC-45、RC-46、RC-48 |
| Copilot | 通过 | 22.6s | RC-44、RC-45、RC-46、RC-48 |

## 已知 live 缺口

- RC-47（真实桥接运行中的取消）不属于任何 live smoke 测试，由 recorded-replay 测试覆盖。
- RC-48（产物目录可见）未纳入 Claude 或 Codex 的 live smoke 测试。

RC 定义见 [runner-protocol.md](runner-protocol.md)：RC-44 真实握手与目录、RC-45 真实 probe auth、RC-46 真实最小 run、RC-47 真实取消、RC-48 产物目录可见。
