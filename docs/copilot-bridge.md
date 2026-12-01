# GitHub Copilot CLI 桥（Phase 2b）

Runner Protocol 0.2 的 GitHub Copilot CLI 适配器：`dist/runners/copilot.js`（源码 `src/runners/copilot.ts` 驱动，`src/runners/copilot-map.ts` 纯翻译，进程与会话层 `src/runners/bridge.ts` 与 Claude、Codex、Antigravity 桥共用，本单未改动它）。每一项声明都以 copilot 1.0.117 原生录制及内置 JSON Schema 为据，录制样本见 [`tests/conformance/fixtures/copilot/`](../tests/conformance/fixtures/copilot/INDEX.md)（2026-12-01）。本文重点记录协议通用性检验与已知偏差（协议未做任何修改）。

## 登记与启动

```json
{ "id": "copilot", "kind": "real",
  "command": ["<node>", "<artifact>/dist/runners/copilot.js", "--mac-runner", "--copilot-bin", "<copilot 可执行文件绝对路径>"],
  "accounts": [{ "id": "copilot-a", "home": "<账号目录：其下的 .copilot 与 .config/gh 存放凭证>", "secret_env": [] }] }
```

| 桥参数 | 缺省 | 说明 |
|---|---|---|
| `--copilot-bin <path>` | `copilot`（按 PATH 查找） | GitHub Copilot CLI 1.0.117 |
| `--pass-env <NAME>` | — | 可重复。需要透传给原生工具的额外环境变量（如 `COPILOT_GITHUB_TOKEN`） |
| `--tier <model>=<low\|mid\|high>` | — | 可重复。为目录中未带 picker 档次的模型指定 runner 缺省 tier，或覆盖既有映射（含 `auto`） |

原生命令固定为：

```
copilot --output-format json --model <model.id> [--reasoning-effort <native>] [--auto-tier <auto_tier>]
        (--session-id <uuid> | --resume <resume.token>)
        --allow-all --no-ask-user --disable-builtin-mcps --no-auto-update
        --usage-output-file <scratch_dir>/.mac-copilot-usage-<segment>.json
```

prompt 通过 stdin 交付（非 TTY 的 stdin 即 prompt 模式，以 `/` 开头的文本也发给模型而非当作命令），写完即关闭 stdin。

- **不继承本地缺省**：`--model`、`--reasoning-effort`（`native !== null` 时）与 `--auto-tier`（`auto` 路由时）均显式传出，不从账号 `settings.json` 继承模型或强度。
- **权限全开与最小暴露**：`--allow-all --no-ask-user` 避免非交互模式静默拒绝或卡住交互提问；`--disable-builtin-mcps` 关闭内置 GitHub MCP Server，防止 agent 获得账号 GitHub API 权限（推送/PR 等）。
- **账号目录与环境白名单**：`MAC_ACCOUNT_HOME` 映射为原生 `HOME`（`.copilot` 与 `.config/gh` 位于 `$HOME` 下），并固定设置 `COPILOT_AUTO_UPDATE=false`、`COPILOT_DISABLE_LOGIN_SHELL_ENV=1`、`COPILOT_DISABLE_RESUME_AUTO_CD=1`。白名单仅包含 PATH/HOME/语言/时区、`GIT_CONFIG_*`、代理与证书变量及 `TMPDIR`/`MAC_RUN_ID`/`MAC_ARTIFACTS_DIR`；`COPILOT_GITHUB_TOKEN`、`GH_TOKEN`、`GITHUB_TOKEN`、`COPILOT_HOME`、`GH_CONFIG_DIR`、`COPILOT_MODEL`、`COPILOT_PROVIDER_*`、`COPILOT_ALLOW_ALL` 一律拦截，除非通过 `--pass-env` 显式放行。

## 能力声明与依据

| 字段 | 值 | 依据 |
|---|---|---|
| `models`、`catalog` | `source: native_query`，`availability: assumed` | SDK 服务模式 `copilot --headless --stdio --no-auto-update` 顺序发送 `connect` + `models.list`（Content-Length 分帧 JSON-RPC），总预算 25 s |
| `interaction` | `modes: [autonomous, interactive]`，`input: resume`，不占槽 | `--session-id <uuid>` 预先指定会话 ID，`--resume <uuid>` 续接且找不到时报错而不新建；交互每轮以 `awaiting_input` 结束 |
| `model_reporting` | `per_event` | `session.auto_mode_resolved`、`model.call_start`、`assistant.message` 均含模型名，首次或变化时发 `model.changed` |
| `effort_reporting` | `session` | `session.usage_checkpoint` 的 `promptCacheBreakState[].models[].reasoning_effort` 回报实际运行强度 |
| `usage` | `streaming: false`，`final_receipt: exact`，`fields: [input_tokens, output_tokens, cache_read_tokens, cache_write_tokens]`，`native_cost: false` | JSONL 流不含 token 计数（仅 `session.usage_checkpoint` 带 credits）；最终由 `--usage-output-file` 写入精确回执 |
| `limits.max_steps` | `false` | prompt 模式无模型调用步数上限参数 |
| `read_only.enforceable`、`forbidden_enforcement` | `false`、`[]` | 桥固定以 `--allow-all` 运行，无可强制的只读/禁止边界 |
| `cancel` | `control_message: true`，`grace_s: 10` | 收到 SIGTERM 后 copilot 在 14 ms 内写出 `abort`/`result`（`exitCode: 143`）并写出 `usage.json` 后退出（`cancel_midtool`） |
| `raw_capture` | `true` | `MAC_RAW_FD=3` 时原生 stdout/stderr 原样写入 fd 3 |
| `events` | `reasoning: false`，`file_changes: false` | 不输出可依赖的逐项文件变更或统一思考事件 |
| `probe` | `levels: [auth]`，`components: [auth]` | SDK 服务模式 `account.getCurrentAuth`（不建会话、不计费），12 s 预算内返回；返回 `authInfo` 为 `ok`，空对象 `{}` 为 `auth_failed` |
| `conformance` | `native_override: true`，`scenarios: true` | `MAC_CONFORMANCE=1` 时通过 `MAC_CONFORMANCE_NATIVE_CMD` 替换原生二进制并注入 `MAC_CONFORMANCE_SCENARIO` |

## 模型目录与 A1 策略表 tier 衔接

- **目录解析**：`models.list` 返回 `{ models, auto }`。`free_educational_quota` 账号下 `models` 为空，仅 `auto`（`defaultTier: balance`）可用；付费账号形态下具体模型按 `policy.state === 'enabled'` 过滤。
- **tier 映射（`tier_source: runner_default`）**：`--tier <id>=<tier>` 优先，否则按 `modelPickerCategory` 映射：`lightweight → low`、`versatile → mid`、`powerful → high`；`auto` 缺省为 `mid`。没有 tier 的模型不进入目录。
- **强度映射**：仅映射归一化阶梯 `minimal / low / medium / high / xhigh / max`（原生 `none` 不提供）。具体模型若存在已知 `defaultReasoningEffort`，不列 `default`（全部显式传 `--reasoning-effort`）；否则保留 `default` 并在 `catalog.note` 说明。`auto` 仅声明 `default`（不传 `--reasoning-effort`，否则 CLI 在启动阶段拒绝，`effort_rejected` 录制）。
- **跨进程多代际快照**：`<home>/.mac-runner/copilot-catalog/<sha256>.json` 按 `(native_version, tiers)` 绑定存储每一代成功查询的目录。`capabilities` 写入并留存；`validate` 从不访问原生服务（只读本会话或最新一代快照，尚未查过时拒绝所有模型）；`run.start` 任一代接受即接受（RC-08/09），无快照时才做一次 `queryCatalog()`。
- **A1 策略表衔接**：`auto` 属于 `controlled: false`（`effort: default`），按 A1 规则在 `uncontrolled_effort: 'deny'` 的任务类下会被准入拒绝（`MODEL_POLICY_EFFORT_UNCONTROLLED`），需由实例在对应任务类或 `runners.copilot` 中显式配置 `uncontrolled_effort: 'allow'`，或在付费目录中选用带显式阶梯强度的具体模型。

## 事件映射、用量口径与错误分类

- **事件映射**：`session.start`/`session.resume` 开启 `session.started`；`session.auto_mode_resolved`/`model.call_start`/`assistant.message` 触发 `model.changed`（`agentId !== undefined` 的子代理事件不计入主对话消息、步数或轮次，但工具调用照常记）；`tool.execution_start`/`tool.execution_complete` 按 `toolCallId` 配对，shell 退出码取自 `shellExecution.exitCode` 或 `result.contents` 的 `shell_exit`（非 0 仍为 `status: 'error'`）；`session.usage_checkpoint` 提取 `reasoning_effort`；`result` 发 `turn.completed`；不在 `copilot 1.0.117` schema 列表中的事件与非 JSON 行按每种一次发 `native.unknown`。
- **用量口径（credits 与 token 如实映射）**：
  - `--usage-output-file` 的 `modelMetrics` 汇总主对话和子代理的全部模型（辅助模型填入 `model.auxiliary`）。
  - `inputTokens` 已包含 `cacheReadTokens` 与 `cacheWriteTokens`（`basis.cache_in_input: true`）。
  - Copilot 按 AI credits（`totalNanoAiu`，10^9 = 1 credit）与 `totalPremiumRequestCost` 计量，**没有美元费用**：桥将 `reasoning_tokens`、`nano_aiu`、`premium_requests`、`ai_credits_status` 放入 `usage.extra`，`native_cost_usd` 恒为 `null`（绝不把 credits 换算或编造成美元，也不填假 token）。
  - `basis.native_scope: 'session'`：`usage.json` 为整条原生会话累计，续接段按 §11.1 规则 4 逐项减去 `usage_baseline`（含 `extra` 数值字段）；基线缺失、计数回退（记入 `extra.usage_reset`）或会话 ID 变更时对应项为 `null` 且 `completeness: 'unknown'`。
  - 未写出 `usage.json`（如启动前认证失败或被 SIGKILL 强杀）时，四项计数全为 `null`、`completeness: 'unknown'`、`basis.source: null`。
- **错误分类**：先按 `session.error` 的 `errorType` / `errorCode`（`context_limit`、`quota`、`rate_limit`、`authentication`、`model_overloaded`），再按 `statusCode`（401/403 → `auth_failed`，402 → `quota_exhausted`，429 → `rate_limited`/`quota_exhausted`，500–504 → `upstream_unavailable`；无本地网关故不报 `gateway_unavailable`），最后按消息或 stderr 文本兜底（`region_restricted` 优先于状态码，未登录、`auto` 拒绝强度、`--resume` 会话不存在均在启动前被识别）。

## 一致性覆盖与真机 Smoke

- **单元测试与原生回放**（`tests/runners/copilot-adapter.test.ts`，离线 61 通过 + 真机 1 默认跳过）：目录解析与多代际快照、能力声明与参数校验、argv/环境白名单、6 份原生录制 golden（RC-13）、7 份合成故障（RC-14/19/20/23/25/51）、RC-08/09、RC-10、RC-27–30/36、RC-34 超时预算与后代进程树清退、RC-41 fd 3、A1 策略表 tier 与 `checkEffective` 衔接；以及 2026-12-01 审查（COP-01–COP-04）的回归用例：SDK 控制查询正常快速退出（`probe`/`capabilities` 各 5 轮）与超时（12 s `probe` / 25 s `capabilities`）对同组与 `setsid` 孙进程的进程树清退（RC-29/34）、`error`/`cancelled`/`rejected` 模型调用计步与子代理隔离（RC-15）、多模型 `session.usage_checkpoint` 按 `effective` 模型取值（与 JSON 键序无关，RC-18）、以及 `resume` 段 credits（`nano_aiu`）重置与缺失基线纳入 `usage_reset`/`unknown`（RC-39）。
- **Phase 1 一致性子集**（`tests/conformance/copilot-phase1.test.ts`，25 通过 / 56 跳过含 fake-runner 与 6 项排除）：通过 `CopilotRunnerAdapter` 原样运行共享 Phase 1 套件，并对 `RC-15 & RC-37`、`RC-16/17/18`、`RC-27/28/30/36`、`RC-39`（含 `credit_reset` 与 `missing_credit_baseline`）提供如实反映 Copilot 行为的变体，以及 `effort_rejected` / `resume_unknown` / `RC-08/09` / `cancel_midtool` 场景。
- **真机 Smoke（默认跳过，手动启用）**：

  ```sh
  MAC_COPILOT_LIVE=1 [MAC_COPILOT_BIN=<copilot>] \
    npx vitest run tests/runners/copilot-adapter.test.ts -t "live smoke"
  ```

  使用临时 `MAC_ACCOUNT_HOME`（软链真实账号的 `.copilot` / `.config/gh` / `.cache/copilot`，不污染真实 HOME），先以不计费的 `probe auth` 和 `capabilities` 检查，再以最便宜的 `auto` 跑一轮写入 `$MAC_ARTIFACTS_DIR/smoke.txt` 的工具交互与一轮最小 `--resume` 续接并校验用量相减。

2026-12-01 审查列出、本轮未补的已知缺口（Phase 3 前补齐）：

- **RC-35**：没有 `permission_prompt` fixture/用例，`permission.requested` 类事件目前被跳过；`--allow-all --no-ask-user` 的非交互说明不能替代 core 必测项的证据。
- **RC-53**：缺 Copilot 可执行产物边界及运行期间打开代码文件的验证，也缺绑定 artifact/features 的完整准入报告（离线 Phase 1 subset 通过不能代表 §16.6 准入）。
- **RC-44–48（live）**：live smoke 默认跳过，未执行独立计费/认证复验；其中 `RC-47` 真实桥运行中取消与进程清退尚未纳入 live smoke（`cancel_midtool` 原生录制不等于当前端点 live 验证）。
- **RC-33**：已覆盖环境变量秘密与 fd 3 金丝雀检查，缺原生输出中包含已知令牌时的脱敏负向检查（协议将该额外检查记为警告）。
- **RC-54 与其他测试边界**：两个账号仅改 `MAC_ACCOUNT_ID` 并复用同一 `HOME`，缺不同 `HOME`/付费与免费目录之间的账号不变量交叉验证；限额、限速、上游、地区故障与 `models.paid.json`（含假设的 `defaultReasoningEffort`）仍为 synthetic；A1 仅覆盖策略函数衔接，未覆盖真实 API 调度后 `auto` 触发 `pause` 的完整流程；`RC-28/29` 仅核对进程组与已追踪后代，未验证 cgroup 边界。

## 已知偏差（Copilot 与 Runner Protocol 0.2 / A1 不完全契合处，未改协议）

1. **`auto` 路由目标与 A1 `uncontrolled_effort` / `effective` 校核存在结构性张力**：`free_educational_quota` 账号仅开放 `auto`（`effort: default`，不受控，CLI 拒绝 `--reasoning-effort`），且 `models.list` 不列出其路由到的具体模型（如 `gpt-6-luna`）。结果：(a) A1 策略表若设 `uncontrolled_effort: deny` 会拒绝 `auto`，必须按任务类或 `runners.copilot` 显式允许；(b) 运行后 `model.effective` 上报 `gpt-6-luna` 时，`checkEffective` 在 `auto`-only 目录中会判为 `out_of_policy (uncatalogued)`，在付费目录中 `auto (mid) → gpt-6-luna (low)` 会触及 `divergent`/`below_floor`。桥不改协议、不做伪装，如实上报原值。
2. **以 credits（`nano_aiu`）和 `premium_requests` 计量，且无流式 token 快照**：`usage.streaming: false`、`native_cost: false`、`native_cost_usd: null`；原生 credits 放入 `usage.extra` 并随 `resume` 做基线差值，不换算美元、不编造流式计数。
3. **`validate` 依赖账号目录下的多代际快照**：同 Antigravity 桥（`<home>/.mac-runner/copilot-catalog/`），未先调 `capabilities` 或原生升级/`--tier` 变更后 `validate` 会拒绝模型。
4. **账号目录直接作为原生 `HOME`**：空 `HOME` 下首次运行 CLI 会在 `$HOME/.cache/copilot` 解出约 325 MB 缓存；且 shell 工具可见账号目录中的 git/ssh 配置，宿主要通过 `GIT_CONFIG_*` 注入 git 身份。
5. **忽视 SIGTERM 被强杀时无用量保底**：无流式 token 快照可回退，若原生在写出 `--usage-output-file` 前被 SIGKILL，回执只能如实报 `completeness: 'unknown'`。
6. **无强制只读、无步数上限、仅有 `auth` 探针**：prompt 模式下未实现 `minimal` 探针、`read_only` 强制或 `limits.max_steps` 计数截断。
