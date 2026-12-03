# 宿主配置：runner 端点与原生账号

核心按 run 的 `runner` 原生拉起对应的桥：`dist/runners/<runner>.js`（`src/core/endpoint.ts`）。桥要用哪个原生账号、
原生 CLI 在哪里，是宿主侧配置，不是协议字段：Supervisor Protocol 与 Runner Protocol 都不带这些值。

## runner 选择

- `Run.runner` 是已注册 runner 的标识。注册来源：`new Runtime({ runners })`（缺省为 `defaultFakeCapabilities()`），
  以及 `createApiServer` 的 `runners`（建服务时登记进 Runtime，后续对该数组的修改即时可见）。
- 能拉起的 runner 只有带桥的这几家：`fake`、`claude`、`codex`、`copilot`、`antigravity`；其他 id 只有在宿主配置里
  显式写了 `bridge`（见下）时才拉起，用的是那一家的桥。
- 错误不回退 fake：
  - `runner_unknown`：没有这个 runner 的桥（或 `dist/runners/<runner>.js` 不存在）。
  - `runner_unregistered`：有桥，但没有登记能力条目。
  - `ACCOUNT_UNKNOWN`：run 的账号不在该 runner 登记的账号里（与 HTTP 的 `ACCOUNT_UNKNOWN` 同口径；不借用其他账号的模型/强度条目）。
  - `account_unconfigured`：真桥的 run 账号没有配置账号目录。
  - `account_home_missing`：配置的账号目录不存在。

  `Runtime.create` 在建单时检查前三类；`Runtime.start` 在改动任何状态之前检查全部五类，失败时 run 保持原状态。
  经 HTTP API 建的 run，runner 已由 A1 校验（`RUNNER_UNKNOWN`），其余在 `start` 时报出。

## 配置来源

二选一，`Runtime` 构造时读一次：

1. `new Runtime({ ..., hostConfig })`；
2. 未传 `hostConfig` 时读环境变量 `MAC_HOST_CONFIG`：一个 JSON 文件的路径，内容同下。两者都没有即为空配置。

```json
{
  "codex":       { "nativeBin": "/abs/bin/codex", "accounts": { "codex-a": "/home/me/.codex" } },
  "claude":      { "nativeBin": "/abs/bin/claude", "accounts": { "claude-a": "/home/me/.claude" } },
  "copilot":     { "nativeBin": "/abs/bin/copilot", "accounts": { "copilot-a": "/srv/mac/copilot-home" } },
  "antigravity": { "nativeBin": "/abs/bin/agy", "path": "/opt/node/bin:/usr/bin:/bin", "accounts": { "agy-a": "/srv/mac/agy-home" } }
}
```

| 键 | 含义 |
|---|---|
| `accounts.<账号>` | 绝对路径，作为该账号的 `MAC_ACCOUNT_HOME`；`MAC_ACCOUNT_ID` 为账号 id。真桥必填 |
| `nativeBin` | 原生 CLI 的绝对路径，经桥自己的参数传入（`--claude-bin`、`--codex-bin`、`--copilot-bin`、`--agy-bin`）；缺省时桥在 `PATH` 上找 |
| `bridge` | 让该 runner id 用另一家的桥拉起（如模拟 runner 用 `fake`）。只在显式配置时生效；无桥的 runner id 必须配它，否则配置无效 |
| `path` | 桥及其原生进程的 `PATH`，每一项都须是绝对目录（空项、`.` 等相对项会按工作区解析，拒绝）。真桥缺省为 `<核心所用 node 的目录>:/usr/bin:/bin`：codex、copilot 是 `#!/usr/bin/env node` 脚本 |

未知 runner、未知键、相对路径（含 `path` 中的空项与相对项）都会让配置加载失败（`host_config_invalid`）。

各桥如何用 `MAC_ACCOUNT_HOME`（以 `src/runners/*-map.ts` 的 `nativeEnv` 为准）：

| runner | 账号目录的用途 | 账号目录应放 |
|---|---|---|
| claude | `CLAUDE_CONFIG_DIR` | Claude Code 配置目录（如 `~/.claude`） |
| codex | `CODEX_HOME` | Codex 目录（如 `~/.codex`） |
| copilot | 原生进程的 `HOME` | 含 `.copilot`（及 `.config/gh`）的家目录；目录快照写在这里 |
| antigravity | 原生进程的 `HOME` | 含 `.gemini` 的家目录；目录快照写在这里 |

## 端点环境

端点环境仍由 `safeEnvironment()` 生成（scrub 与代理/TLS 透传口径不变），之后只覆盖：

- `MAC_ACCOUNT_HOME`、`MAC_ACCOUNT_ID`：配置了该账号时；
- `PATH`：真桥，或配置了 `path` 时；
- `MAC_RUN_ID`（一直如此）。

`HOME` 保持核心的私有目录 `<root>/accounts/<账号>`。fake runner 未配置时，命令行与环境与此前逐字节一致：
`MAC_ACCOUNT_HOME=HOME=<root>/accounts/<账号>`、`MAC_ACCOUNT_ID=fake`、`PATH=/usr/bin:/bin`。

## 能力目录文件

带模型策略上下文的 run 每段仍写 `caps-<段>.json`（`{effort, native}` 口径）。只有 fake 接受 `--caps <文件>`；
真桥的参数解析不认 `--caps` 与 `--resume`（遇到即 exit 64），目录由桥向原生 CLI 查询，续接由 `run.start.resume` 表达，
所以核心不给真桥传这两个参数。

## live 验证

`node tools/live/native-launch.mjs [--runners claude,codex,copilot,antigravity] [--out <目录>]`（计费，不进 `npm test`）：
写宿主配置文件并经 `MAC_HOST_CONFIG` 交给 Runtime，对每家用核心解析出的端点开一次控制会话（不计费）取目录登记能力条目，
再只经 `Runtime.create/start/tick` 跑一单最小真实 run（建 `hello.txt`）。copilot、antigravity 的账号目录是 `<out>/accounts/<runner>`，
其中的 `.copilot`、`.config/gh`、`.cache/copilot` 或 `.gemini` 链到真实目录。证据写在 `<out>/evidence.json`。
