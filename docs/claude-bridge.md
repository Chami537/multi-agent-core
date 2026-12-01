# Claude Code 桥（D2c）

Runner Protocol 0.2 的 Claude Code 适配器：`dist/runners/claude.js`（源码 `src/runners/claude.ts` 驱动，`src/runners/claude-map.ts` 纯翻译；
进程、信号与会话层在 `src/runners/bridge.ts`，与 Codex 桥共用，Phase 2b 起从 `claude.ts` 迁出，行为不变、Claude 套件全部照旧通过）。
每个运行会话驱动一个 `claude -p --output-format stream-json --verbose` 进程。下面每一项声明都以原生录制或原生二进制为证据，
录制样本见 [`tests/conformance/fixtures/claude/`](../tests/conformance/fixtures/claude/INDEX.md)（Claude Code 2.1.310，2026-11-30）。
本文是附录 B「Claude Code」一列的实现核实结果。

## 登记与启动

```json
{ "id": "claude", "kind": "real",
  "command": ["<node>", "<artifact>/dist/runners/claude.js", "--mac-runner", "--claude-bin", "<claude 可执行文件绝对路径>"] }
```

| 桥参数 | 缺省 | 说明 |
|---|---|---|
| `--claude-bin <path>` | `claude`（按 PATH 查找） | 宿主整理后的 PATH 通常找不到用户目录下的 claude，登记项应给绝对路径 |
| `--permission-mode <mode>` | `bypassPermissions` | 原样传给 `--permission-mode`。缺省与 §12.3 的威胁模型一致（agent 本就能运行任意 shell）；它不是隔离手段，桥也不声明任何 enforced 能力 |
| `--pass-env <NAME>` | — | 可重复。登记项 `secret_env` 中原生工具需要的额外变量 |

原生进程固定附加 `--permission-prompts none`：无头模式下任何需要确认的操作直接被拒绝，不会挂起等待（RC-35）。
prompt 经 stdin 交付（单个 argv 字符串受 128 KiB 的 `MAX_ARG_STRLEN` 限制，装不下 900 KiB 的 prompt）。
账号目录 `MAC_ACCOUNT_HOME` 映射为 `CLAUDE_CONFIG_DIR`。传给原生工具的环境是白名单：PATH/HOME/语言/时区、git 配置注入变量、
Anthropic 凭证与网关地址、代理与证书变量，加上 `MAC_RUN_ID`、`MAC_ARTIFACTS_DIR`、`TMPDIR=scratch_dir`、`DISABLE_AUTOUPDATER=1`；
`MAC_*` 控制变量以及 `CLAUDE_EFFORT`、`ANTHROPIC_MODEL` 这类会暗中改变模型或强度的变量一律不传。

## 能力声明与依据

| 字段 | 值 | 依据 |
|---|---|---|
| `interaction` | `modes: [autonomous, interactive]`，`input: resume`，不占槽 | `--resume <id>` 沿用同一会话 ID（`resume_turn2`）。stream-json 中没有「对话结束」信号，所以交互 run 的每一轮都以 `awaiting_input` 结束，`resume_token` 就是原生会话 ID；结束由宿主决定（§9.4） |
| `model_reporting` | `per_event` | 生效模型只取 API 响应中的 `assistant.message.model`，或 `system/model_fallback` 的 `fallbackModel`。init 的 `model` 只是回显请求（`model_unavailable` 中它回显了不存在的模型），不算证据；`<synthetic>` 永远不算 |
| `effort_reporting` | `none` | `--effort` 会按模型静默降级，生效值只出现在 hook 输入、Bash 的 `CLAUDE_EFFORT` 与 SDK 控制通道里，stream-json 中没有，所以 `effective` 恒为 `null` |
| 强度映射 | `default→不传`，`low/medium/high/xhigh/max→同名` | 2.1.310 内置模型表中四个模型都带 `effort`、`xhigh_effort`、`max_effort` 能力；`default_effort` 取内置表的原生缺省（Fable 为 high，其余为 medium）。没有 `minimal` |
| `models`、`catalog` | 四个 Claude 5 模型，`source: static`，`availability: assumed` | 静态目录没有 7 天内的证据，不得标 `verified` |
| `usage` | `streaming: true`，`final_receipt: exact`，四项齐全，`native_cost: true` | 见下节 |
| `limits.max_steps` | `false` | `--max-turns` 存在并已录制（`max_turns`），但它只约束主循环：Agent 工具的子代理、agent 自己从 Bash 调用 claude，都在上限之外进行模型调用，因此不能声明为强制执行。`num_turns` 也不等于模型调用次数（一次调用报 2） |
| `read_only.enforceable`、`forbidden_enforcement` | `false`、`[]` | 权限模式与工具白名单都是 agent 可绕过的 advisory 级（§12.2），未经 RC-42/43 的绕过测试 |
| `cancel` | `control_message: true`，`grace_s: 10` | SIGTERM 后原生进程 0.67 秒内退出（`cancel_midtool`） |
| `raw_capture` | `true` | `MAC_RAW_FD=3` 时原生 stdout/stderr 字节写入 fd 3，其余位置不写原始输出 |
| `events` | `reasoning: true`，`file_changes: false` | thinking 块映射为 `reasoning`（只有签名时 `text: null, redacted: true`）；原生不报告文件变化，Bash 也能改文件，不从工具调用推断 |
| `probe` | `levels: [auth]`，`components: [auth]` | `claude auth status` 是本地 JSON 查询，不计费；`loggedIn:false` 时退出码 1。没有网关组件：网关地址属环境配置，没有可调用的健康接口 |
| `conformance` | `native_override: true`，`scenarios: true` | 场景值原样放入原生替身的 `MAC_CONFORMANCE_SCENARIO`；没有 `MAC_CONFORMANCE_NATIVE_CMD` 时带场景的启动以 `CONFORMANCE_NATIVE_OVERRIDE_REQUIRED` 拒绝 |

validate 使用标准规则 ID（`MODEL_UNKNOWN`、`EFFORT_UNSUPPORTED`、`READ_ONLY_UNSUPPORTED`、`MAX_STEPS_UNSUPPORTED`、`FORBIDDEN_UNSUPPORTED`），
另有 `RESUME_REQUIRES_INTERACTIVE` 与上面的一致性规则，并一次列出全部违规。

## 事件映射

| 原生行 | 协议事件 |
|---|---|
| 第一行（通常是 `system/init`） | `session.started`（会话 ID 与原生版本取自 init；生效模型此时为 `null`） |
| `assistant`，新的 `message.id` | 步数加 1；模型首次出现或变化时发 `model.changed`；`text`→`message`，`thinking`→`reasoning`，`tool_use`→`tool.call`；随后发累计 `usage` |
| `assistant` 带 `error` / `is_api_error_message` / `<synthetic>` | 不发事件、不算工作，作为结局分类的证据 |
| `user` 中的 `tool_result` | `tool.result`：被权限拒绝（`system/permission_denied` 或 `permission_decision` 为 deny/reject）为 `denied`，`is_error` 为 `error`，`Exit code N` 解析为退出码 |
| `result` | 结清用量，`turn.completed`；同一进程可以有多个 result（后台任务完成后会再跑一轮），以最后一个决定结局 |
| `system/api_retry` | 非致命 `error`（原生自行重试） |
| `system/model_fallback` 等回退 | `model.changed`（`evidence: system.<subtype>`） |
| `rate_limit_event` 的 `allowed_warning`/`rejected` | `limit.notice`；`rejected` 的结构化 `resetsAt` 用于随后的限额错误 |
| `system/compact_boundary` | `message`（`role: system`） |
| 已知的进度、界面、任务类行 | 丢弃或记为 `log` |
| 其他类型、子类型和非 JSON 行 | `native.unknown` |

`message.final` 只在原生给出 `stop_reason: end_turn` 时为 `true`。stream-json 中逐块输出的助手消息不带这个值，
桥又必须逐行立即转发（RC-04），不能等下一行再判断，所以实际上 `final` 为 `false`，本轮最后一条消息以 `run.finished.final_message` 为准。

## 用量口径

- `result.usage` 只覆盖主循环（二进制内的字段说明原文：「MAIN AGENT LOOP ONLY — excludes Task subagent, sidechain, and auxiliary model calls」）。
  结束回执取 `model_usage_since_last_result`：本进程自上一次 result 以来所有模型（含子代理与辅助模型）的计数与 `costUSD`；多个 result 逐项相加。
- `total_cost_usd` 与 `modelUsage` 在 `--resume` 时恢复为整个原生会话的累计值（`resume_turn2`：0.00487601 = 0.0034774 + 0.00139861），不能当本段费用。
  因此 `basis.native_scope` 为 `segment`，`native_cumulative` 为 `null`，`usage_baseline` 不参与计算（§11.1 规则 4）。
- 流式 `usage` 是各条助手消息 `message.usage` 之和（`completeness: partial`）。其中的输出计数是消息开始时的快照，明显偏低（`ok_tools` 流式 39、结束 340）；
  结束回执不小于任何一次流式快照，若出现更小的值，取已发出的值并在 `extra.usage_clamped` 中列出。
- 缓存单列：`cache_in_input: false`。`extra` 只放可逐段相加的原值：`thinking_tokens`、`web_search_requests`。
- 取消或进程中途结束时，回执就是最后的流式快照，`completeness: partial`，`native_cost_usd: null`。没有任何模型调用的失败（比如未登录）回报原生给出的 0。

## 错误分类

先看结构化字段（助手消息的 `error` 枚举、result 的 `subtype`、`api_error_status`），文本只作兜底，并在 `evidence.classified_by` 中注明。

| 原生证据 | `code` |
|---|---|
| `authentication_failed`、`oauth_org_not_allowed`、`account_on_hold`、`verification_required`、`cloud_credential_error`；401/403 | `auth_failed` |
| `billing_error`；`rate_limit` 且 `rate_limit_event` 为 rejected 或文本为「hit your … limit」 | `quota_exhausted`（`resets_at` 只取结构化时间、带时区的时间戳或相对时长；只有本地钟点时为 `null`） |
| 其余 `rate_limit`；429 | `rate_limited`（不臆测等待时间） |
| `overloaded`；529 | `upstream_unavailable` |
| `server_error`；500–504 | 配置了非官方 `ANTHROPIC_BASE_URL`（经网关）时为 `service_unavailable`（归属 `unknown`），否则为 `upstream_unavailable`；从不报 `gateway_unavailable` |
| `model_not_found` | `model_unavailable` |
| `invalid_request`；400/413 | `invalid_request`（文本为地区限制时为 `region_restricted`，上下文超长时为 `context_overflow`） |
| `subtype: error_max_turns` | `step_limit_reached` |
| 没有 result 就退出 | `runner_crash`（附退出码或信号与 stderr 尾部） |
| 原生工具无法启动、其他无法识别的失败 | `runner_internal` |

`work_started` 在第一条真实助手输出或工具调用之后为 `true`；合成的 API 错误消息不算。

## 取消与进程清退

`run.cancel`、SIGTERM、stdin EOF 走同一条路径：向原生进程发 SIGTERM；到 `grace_s − 0.7` 秒（`run.cancel` 带的 `grace_s` 更小时取它）仍未退出，
就对原生进程及其整棵进程树发 SIGKILL；然后发出唯一一条 `run.finished`（`cancelled`，带已收集的用量），退出码 0。

Claude 的 Bash 工具以 setsid 运行命令（录制时观察到 `bash` 自成会话，命令再单独成组），这些进程不在桥的进程组里。
桥因此每 200 ms 按父进程号记录原生进程的后代（pid 加启动时间，防止 pid 复用），结束前杀掉其中仍存活的进程及其进程组，
并清理留在自己进程组内的孤儿（仅当桥是组长，即由 shim 以 detached 方式拉起时）。桥退出前先排空 stdout，避免长行被截断。

## 一致性子集（离线样本模式）

`tests/conformance/claude-phase1.test.ts` 用 `ClaudeRunnerAdapter` 原样运行共享的 Phase 1 套件，原生工具由回放替身代替。

| 用例 | 结果 |
|---|---|
| RC-01–RC-07/08/09、`-32006`、RC-10、RC-12、RC-24、RC-25、RC-26、RC-27/28/30/36、RC-31、RC-33、RC-34、RC-54 | 共享用例直接通过（RC-07/08 的拒绝矩阵含 `MAX_STEPS_UNSUPPORTED`；RC-31 缺省静默 3 秒，`MAC_RC31_SILENCE_S=60` 按规格跑满） |
| RC-38、RC-40 | 不适用（`input` 不是 stdin；未声明 `max_steps`），跳过 |
| RC-15 & RC-37 | 共享用例写死了 fake 的数值（`source: null`、`cache_in_input: null`、25/9 个令牌）；以 Claude 版本的用例替代 |
| RC-16/17/18 | 共享用例要求场景指定的证据名 `native_header_model`；以 Claude 版本替代（证据名 `system.model_fallback`、`assistant_message`） |
| RC-39 | 共享用例要求续接段以 `completed` 结束，与上面的交互语义不符；以 Claude 版本替代（`awaiting_input`、按段用量、从不为负） |

另外 `tests/runners/claude-adapter.test.ts` 覆盖：七份原生录制经真实桥进程的 golden 比对（RC-13），各合成故障的映射（RC-14、16、17、19–21、23、32、35、51；RC-22/52 只适用于声明了网关组件的 runner），
取消的三种触发方式与进程清退（RC-27–30），孙进程清理（RC-29），fd 3 原始输出（RC-41），probe（RC-10），以及默认跳过的真实冒烟测试：

```sh
MAC_CLAUDE_LIVE=1 [MAC_CLAUDE_BIN=<claude>] [MAC_CLAUDE_LIVE_HOME=<账号配置目录>] npx vitest run tests/runners/claude-adapter.test.ts -t "live smoke"
```

它会用最便宜的模型做一次极小的计费调用（RC-44/45/46）。错误类用例目前都基于 `synthetic_fault`，Phase 3 验收前需要换成原生录制（§16.8）。

## 已知限制

- 运行时（`src/core/runtime.ts`）仍固定拉起 fake runner；把 claude 登记项接入调度不在本单范围内。
- 强度的生效值无法回报（见上）。可行的取证途径（hook 输入的 `effort.level`、stream-json 输入模式下控制通道的 `get_settings`）留待后续。
- 不支持 stdin 交互模式；`--input-format stream-json` 可以做到，但需要另行实现轮次边界与 `input.requested`。
- 只有 `auth` 探针；`minimal` 探针未实现，模型目录因此一直是 `assumed`。
- 进程树按 200 ms 轮询记录：在两次轮询之间完成「拉起并脱离」的孙进程可能漏记，最终依赖宿主的 scope 清退。
- 未传 `--forward-subagent-text`，子代理的消息与模型调用不在事件流里；它们的用量会在 result 的 `model_usage_since_last_result` 中结清，但 `steps` 只统计主循环可见的调用。
- `default_effort` 是内置模型表的缺省；账号配置中的 `effortLevel` 可能改变不传 `--effort` 时的实际强度，桥无从得知。
