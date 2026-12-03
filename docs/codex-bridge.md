# Codex CLI 桥（Phase 2b）

Runner Protocol 0.2 的 Codex CLI 适配器：`dist/runners/codex.js`（源码 `src/runners/codex.ts` 驱动，`src/runners/codex-map.ts` 纯翻译，
进程与会话层 `src/runners/bridge.ts` 与 Claude 桥共用、不含原生细节）。每个运行会话驱动一个 `codex exec --json` 进程。
下面每一项声明都以原生录制或原生二进制为证据，录制样本见 [`tests/conformance/fixtures/codex/`](../tests/conformance/fixtures/codex/INDEX.md)
（codex-cli 0.162.1，asuka，2026-12-01）。本文是附录 B「Codex」一列的实现核实结果。

## 登记与启动

```json
{ "id": "codex", "kind": "real",
  "command": ["<node>", "<artifact>/dist/runners/codex.js", "--mac-runner", "--codex-bin", "<codex 可执行文件绝对路径>"] }
```

| 桥参数 | 缺省 | 说明 |
|---|---|---|
| `--codex-bin <path>` | `codex`（按 PATH 查找） | npm 安装的 `codex` 是一个 Node 包装进程，再拉起 musl 原生二进制；两者都可以作为 `--codex-bin` |
| `--pass-env <NAME>` | — | 可重复。登记项 `secret_env` 中原生工具需要的额外变量（比如改用 API key 时） |
| `--tier <model>=<low\|mid\|high>` | — | 可重复。给目录中的模型指定 runner 缺省档位，覆盖下面的家族规则，也可以让隐藏或无规则的模型进入目录 |

原生命令固定为：

```
codex exec [resume] --json --ignore-user-config --skip-git-repo-check -m <model.id> [-c model_reasoning_effort="<native>"]
           -c sandbox_mode="danger-full-access" -c approval_policy="never" [<thread_id>] -
```

- **不继承本地配置**：`--ignore-user-config` 不加载 `$CODEX_HOME/config.toml`，认证仍取自 `CODEX_HOME`。录制账号的 config.toml 写着
  `model = "gpt-6.1-sol"`、`model_reasoning_effort = "high"` 和自定义 provider；实测（live smoke 的 rollout `turn_context`）运行时用的是请求的模型、
  请求的强度和 `openai` provider。因此强度为 `default` 时，生效的是目录的 `default_reasoning_level`，而不是本机配置。
- **项目级配置（工作树里的 `.codex/config.toml`）同样不进入运行**。`--help` 只说该标志忽略 `$CODEX_HOME/config.toml`，所以单独核实过（codex-cli 0.162.1，
  2026-12-01，请求发往本机抓包服务、不计费）：codex 只对「受信任」的项目加载项目配置，而信任记录写在 `$CODEX_HOME/config.toml` 里；带上
  `--ignore-user-config` 后，即使账号把该工作树标为 trusted，项目配置里的 `model_reasoning_effort = "low"` 和 `developer_instructions` 也都没有进入
  `exec` 与 `exec resume` 的请求（请求里是目录缺省 `medium`）；去掉该标志的对照组两者都生效。这个结论由默认跳过的本地用例固定下来，升级 CLI 后要重跑：
  `MAC_CODEX_LOCAL=1 [MAC_CODEX_BIN=<codex>] npx vitest run tests/runners/codex-adapter.test.ts -t "config isolation"`。
- **目录查询的边界与调用方责任**：`codex debug models` 不接受 `--ignore-user-config`。桥在 `/` 下运行它（以及 `--version`、`login status`），
  所以桥的工作目录带不进项目配置；但账号目录自己的 `config.toml` 仍会被读到。实测其中的 `model`、`model_reasoning_effort` 不改变目录输出
  （各模型的 `default_reasoning_level` 来自目录本身），会影响目录的是改变 provider 或目录来源的设置。**账号目录的维护方负责**不在登记给桥的
  `CODEX_HOME/config.toml` 里设置这类项；运行本身不受影响（`--ignore-user-config`），受影响的只会是 `capabilities.models` 与 validate 所依据的目录。
  宿主侧另有一层：A1 策略对受控模型拒绝 `default` 强度（`model-policy-admission.ts`），受控运行总是显式传强度。
- prompt 经 stdin 交付（参数 `-`）。`exec resume` 的 prompt 同样走 stdin，会话 ID 是 `-` 之前的位置参数。
- `exec resume` 没有 `-s/--sandbox` 参数，不设置时恢复段落在 `read-only` 沙箱（录制中 apply_patch 被拒，流中只有一句助手消息、stderr 一行 ERROR）。
  所以沙箱和审批策略对新会话与恢复段统一用 `-c` 传入；`-c sandbox_mode` 在恢复段生效已由 rollout 证实。
- 沙箱固定为 `danger-full-access`，与 Claude 桥缺省 `bypassPermissions` 的理由相同（§12.3 的威胁模型：agent 本就能运行任意 shell）。
  `workspace-write` 不作为选项提供：它默认关闭网络，且 `/tmp` 可写（实测写出了 writable_roots 之外的 `/tmp` 路径），既不是隔离，又会破坏常规任务。
- 账号目录 `MAC_ACCOUNT_HOME` 映射为 `CODEX_HOME`。传给原生工具的环境是白名单：PATH/HOME/语言/时区、git 配置注入变量、代理与证书变量，
  加上 `MAC_RUN_ID`、`MAC_ARTIFACTS_DIR`、`TMPDIR=scratch_dir`；`MAC_*` 控制变量、外部的 `CODEX_HOME`、`OPENAI_API_KEY`/`OPENAI_BASE_URL`
  这类会改变凭证或路由的变量一律不传，需要时用 `--pass-env` 显式登记。

## 能力声明与依据

| 字段 | 值 | 依据 |
|---|---|---|
| `models`、`catalog` | `source: native_query`，`availability: assumed` | 见下节「模型目录与 tier」 |
| `interaction` | `modes: [autonomous, interactive]`，`input: resume`，不占槽 | `exec resume <thread_id>` 续接同一线程（`resume_turn2`，`thread.started` 报回同一 ID）。exec 流中没有「对话结束」信号，交互 run 的每一轮都以 `awaiting_input` 结束，`resume_token` 就是 `thread_id` |
| `model_reporting` | `none` | `exec --json` 的任何一行都不含模型名。rollout 文件的 `turn_context.model` 只是回显请求（与 Claude 的 init.model 同理），不算证据 |
| `effort_reporting` | `none` | 同上；`turn_context.effort` 在不传强度时干脆缺失 |
| 强度映射 | `default→不传`，目录中的 `low/medium/high/xhigh/max→同名`（`-c model_reasoning_effort`） | 目录的 `ultra` 不在归一化阶梯上，映射到 `max` 又会破坏单射（§6.3 规则 2），所以不提供，并写进 `catalog.note`。没有 `minimal` |
| `usage` | `streaming: false`，`final_receipt: exact`，四项齐全，`native_cost: false` | 只有 `turn.completed` 带用量，turn 进行中没有任何用量行；没有费用字段 |
| `limits.max_steps` | `false` | exec 没有步数上限参数；流中也看不到单次模型调用（`steps` 恒为 `null`） |
| `read_only.enforceable`、`forbidden_enforcement` | `false`、`[]` | 桥固定 `danger-full-access`；原生沙箱未经 RC-42/43 的绕过测试，不声明 |
| `cancel` | `control_message: true`，`grace_s: 10` | SIGTERM 后包装进程转发信号，原生 0.10 秒内以退出码 0 退出（`cancel_midtool`） |
| `raw_capture` | `true` | `MAC_RAW_FD=3` 时原生 stdout/stderr 字节写入 fd 3 |
| `events` | `reasoning: true`，`file_changes: false` | `reasoning` 项映射为 `reasoning`（摘要，`summary: true`），只在配置推理摘要时出现，桥不传该配置；`file_change` 项只覆盖 apply_patch，shell 改的文件看不到，所以不声明 `file_changes`，而是作为 `edit` 类工具调用回报 |
| `probe` | `levels: [auth]`，`components: [auth]` | `codex login status` 是本地查询，不计费：已登录时 stderr `Logged in using ChatGPT`、退出码 0；未登录时 `Not logged in`、退出码 1 |
| `conformance` | `native_override: true`，`scenarios: true` | 场景值原样放入原生替身的 `MAC_CONFORMANCE_SCENARIO` |

## 模型目录与 tier（与 A1 策略表的衔接）

- 目录不写死：每个会话第一次需要时运行 `codex debug models`（本地，约 60 ms），按账号的 `CODEX_HOME` 读取。已登录账号得到原生缓存的远端目录，
  空目录得到二进制内置目录，两者的模型集合不同（fixture 中 `catalog.account.json` 与 `catalog.bundled.json`），所以 `catalog.source` 是 `native_query`。
  查询失败时 `models` 为空、`catalog.note` 说明原因，validate 对任何模型报 `MODEL_UNKNOWN`，不编造目录。
- 每个模型的 `efforts` 取自 `supported_reasoning_levels`，`default_effort` 取自 `default_reasoning_level`；`upgrade` 中给出的 `retirement_at` 与升级目标写入模型 `note`，缺哪项就不写哪项（内置目录的升级项多数没有 `retirement_at`）。
- 只提供 `visibility: list` 的模型；隐藏模型（`codex-auto-review`、`gpt-reserve` 等内部模型）只有用 `--tier` 登记后才提供。
- **tier 是 runner 缺省档位（A1 中的 `tier_source: runner_default`）**，按模型家族给出：`*-astra`、`*-sol` 为 `high`，`*-terra` 为 `mid`，`*-luna` 为 `low`。
  依据是目录自身的描述（Astra「complex coding and professional work」，Sol「near-Astra performance」，Terra「balanced」，Luna「fast and affordable … easier tasks」）。
  没有家族后缀的模型（比如内置目录里的 `gpt-5.5`）没有缺省档位，不进入目录，直到登记项用 `--tier` 给出；实例配置仍可按 A1 覆盖（`tier_source: instance_config`）。
  `preferred_for_tier` 属于实例配置，桥不声明。
- 桥本身不选模型、不选强度：模型与强度只来自 `run.start`，A1 策略对它们的约束由宿主执行。

## 事件映射

| 原生行 | 协议事件 |
|---|---|
| `thread.started` | `session.started`（`native_session_id = thread_id`）；第一行不是它时以 `null` 开始，之后补记 ID |
| `turn.started` | 不发事件 |
| `item.completed` `agent_message` | `message`（`final` 恒为 `false`：流中没有结束标记，本轮最后一条消息以 `run.finished.final_message` 为准） |
| `item.completed` `reasoning` | `reasoning`（`summary: true`） |
| `item.started`/`item.completed` `command_execution` | `tool.call`（`kind: shell`，摘要为命令）/ `tool.result`（`status` `completed→ok`，否则 `error`；带 `exit_code`、`aggregated_output`） |
| `item.started`/`item.completed` `file_change` | `tool.call`（`kind: edit`，摘要为 `kind path` 列表）/ `tool.result` |
| `item.completed` `error` | `log`（`warn`）：原生的非致命提示，比如模型元数据缺失、WebSocket 回退到 HTTPS |
| `error`，文本为 `Reconnecting... n/m (<原因>)` | 非致命 `error`（原生自行重试，按原因分类，`retryable: true`） |
| 其他 `error` | `log`（`warn`）；它与随后的 `turn.failed` 是同一个错误 |
| `turn.completed` | 结清用量，`turn.completed`（`end_turn`） |
| `turn.failed` | `turn.completed`（`other`），其 `error.message` 决定结局分类 |
| `item.updated` 等已知 item 的中间状态 | 丢弃 |
| 其他类型、未知 item 类型和非 JSON 行 | `native.unknown`（item 记为 `item/<type>`） |

结局：取消为 `cancelled`；最后一个 turn 以 `turn.completed` 结束为 `completed`（交互 run 为 `awaiting_input`），即使退出码不为 0；
以 `turn.failed` 结束为 `failed` 并分类；没有 turn 结束就退出为 `runner_crash`；原生无法启动为 `runner_internal`。
`work_started` 在第一条助手消息、推理摘要或工具调用之后为 `true`；`error` 项不算工作。

## 用量口径

- `turn.completed.usage` 是**原生线程**的累计值：同一 exec 内是本 turn 所有模型调用之和（`ok_tools`：4 次调用的 input 相加正好是 55964），
  `exec resume` 时原生先恢复整个线程的累计（`resume_turn2`：140512 = 55964 + 28711 + 55837，与 rollout 的 `thread_token_usage` 一致）。
- 因此 `basis.native_scope` 为 `session`，`native_cumulative` 给出原值；新线程（`resume` 为 `null`）四项直接取累计值，恢复段按 §11.1 规则 4
  计算「本段 = 累计 − `usage_baseline`」：基线为 `null`、某项缺失、计数回退（列入 `extra.usage_reset`）或线程 ID 与 token 不同，相应项为 `null`、`completeness: unknown`，从不出现负数。
- 映射：`input_tokens`（已含缓存命中，`cache_in_input: true`）、`cached_input_tokens→cache_read_tokens`、`cache_write_input_tokens→cache_write_tokens`、
  `output_tokens`；`reasoning_output_tokens` 原样放入 `extra`（它是输出的一部分，不另加）。`source` 为 `turn.completed.usage`。
- 取消或进程中途结束时没有任何回执：四项为 `null`、`completeness: unknown`、`native_scope: unknown`、`native_cumulative: null`，而不是 0。
  这时 resume 链的下一段基线为 `null`，按规则 4 报 `unknown`。

## 错误分类

exec 只以文本报告致命错误，有两种形态：错误体被序列化成 JSON 放进 `message`（`model_unavailable`：`status`、`error.code`、`error.message`），
或 `unexpected status NNN <reason>: …`（`auth_failed`）。先看结构化 `error.code`，再看 HTTP 状态，文本只作兜底，并在 `evidence.classified_by` 中注明。
结构化码只收语义明确的几种；`server_error`、`invalid_request_error` 这类不比状态码多说什么的，仍按状态码分类。

| 原生证据 | `code` |
|---|---|
| `error.code`（没有 `code` 时取 `error.type`）为 `model_not_found` | `model_unavailable`（结构化） |
| …为 `context_length_exceeded` | `context_overflow`（结构化） |
| …为 `insufficient_quota`、`usage_limit_reached` | `quota_exhausted`（结构化；`resets_at` 规则同下面的文本兜底） |
| …为 `rate_limit_exceeded` | `rate_limited`（结构化；只取文本中明说的等待时长） |
| …为 `invalid_api_key` | `auth_failed`（结构化） |
| …为 `unsupported_country_region_territory` | `region_restricted`（结构化） |
| 文本为地区限制（即使是 403） | `region_restricted` |
| 文本为上下文超长 | `context_overflow` |
| `[usageLimitExceeded]`、「hit your usage limit」等 | `quota_exhausted`（`resets_at` 只取带时区的时间戳或相对时长；「6:18 PM」这样的本地钟点为 `null`） |
| 401/403 | `auth_failed` |
| 429 | `rate_limited`（不臆测等待时间） |
| 500–504 | `upstream_unavailable`（`--ignore-user-config` 不加载自定义 provider，桥不经网关；从不报 `gateway_unavailable`） |
| 400/413 | `invalid_request` |
| 没有 turn 结束就退出 | `runner_crash`（附退出码或信号与 stderr 尾部） |
| 原生工具无法启动、其他无法识别的失败 | `runner_internal` |

## 取消与进程清退

与 Claude 桥相同（同一份 `bridge.ts`）：`run.cancel`、SIGTERM、stdin EOF 走同一条路径；向原生发 SIGTERM，到 `grace_s − 0.7` 秒仍未退出就对原生及其整棵进程树发 SIGKILL，
然后发出唯一一条 `run.finished`（`cancelled`）并以 0 退出。真实 codex 收到 SIGTERM 以 0 退出且不输出结束行，所以 `cancelled` 只取决于是否发起了取消，不看退出码。
codex 以独立会话（setsid）运行 shell 命令，另外拉起 `codex-code-mode-host` 和插件 MCP 服务；桥每 200 ms 按父进程号记录原生后代，结束前清掉仍存活的进程。
原生拉起失败（比如工作目录已不存在）时，`error` 事件里就停掉进程树轮询，再发终态事件（D2C-01 的教训，有专门的用例）。

## 一致性子集（离线样本模式）

`tests/conformance/codex-phase1.test.ts` 用 `CodexRunnerAdapter` 原样运行共享的 Phase 1 套件，原生工具由回放替身代替。

| 用例 | 结果 |
|---|---|
| RC-01–RC-07/08/09、`-32006`、RC-10、RC-12、RC-24、RC-25、RC-26、RC-31、RC-33、RC-34、RC-54，以及 RC-04 | 共享用例直接通过。RC-07/08 的拒绝矩阵含 `MAX_STEPS_UNSUPPORTED`（声明 `limits.max_steps: false` 的 runner 都要过）；RC-31 缺省静默 3 秒，`MAC_RC31_SILENCE_S=60` 按规格跑满 60 秒；RC-33 查 stdout、stderr，fd 3 由下面的 RC-41 用例查 |
| RC-38、RC-40 | 不适用（`input` 不是 stdin；未声明 `max_steps`），跳过 |
| RC-15 & RC-37 | 共享用例写死了 fake 的数值；以 Codex 版本替代（不伪造流式用量，回执精确、口径如实） |
| RC-16/17/18 | 共享用例要求场景产生 `model.changed`；exec 不报告模型，以 Codex 版本替代（不发 `model.changed`，生效值恒为 `null`） |
| RC-27/28/30/36 | 共享用例要等一条流式 `usage` 再取消；以 Codex 版本替代（等工具调用或消息，三种取消路径都在宽限期内结束且进程组为空） |
| RC-39 | 共享用例要求续接段以 `completed` 结束、缓存计数为 `null`；以 Codex 版本替代（`awaiting_input`，会话级基线的四种情形） |

另外 `tests/runners/codex-adapter.test.ts` 覆盖：目录解析与 tier 规则，六份原生录制经真实桥进程的 golden 比对（RC-13），各合成故障的映射
（RC-14、19、20、23、25、32、51；`quota_local_time_only`、`rate_limited`、`upstream_unavailable`、`region_restricted`、`unknown_event`、`reasoning_summary`
既在翻译层、也经真实桥进程回放），结构化错误码分类，取消的三种触发方式与进程清退（RC-27–30），孙进程清理（RC-29），
fd 3 原始输出（RC-41：原生 stderr 非空时同样逐字写入 fd 3、不在桥的 stderr 重复，环境中的金丝雀不出现在 fd 3、stdout、stderr），probe（RC-10），
目录查询失败，拉起失败时的计时器清理，默认跳过的本地配置隔离用例（见「登记与启动」），以及默认跳过的真实冒烟测试：

```sh
MAC_CODEX_LIVE=1 [MAC_CODEX_BIN=<codex>] [MAC_CODEX_LIVE_HOME=<账号 CODEX_HOME>] [MAC_CODEX_LIVE_MODEL=<模型>] \
  npx vitest run tests/runners/codex-adapter.test.ts -t "live smoke"
```

它从实时目录中选 `low` 档模型（或指定的模型），做一次带工具调用的交互轮次和一次 resume 轮次，都是极小的计费调用（RC-44/45/46），
并检查 resume 段的用量是累计值减去基线。2026-12-01 在 asuka 上通过（gpt-6-luna，low，12.6 秒）。

### 已知覆盖缺口与 Phase 3 验收前待补项

- **原生录制（§16.8，Phase 3 验收前必须补齐）**：错误类样本中只有 `auth_failed`、`model_unavailable` 是原生录制。
  `quota_local_time_only`、`rate_limited`、`upstream_unavailable`、`region_restricted` 是 `synthetic_fault`（报告中标 `evidence: synthetic`），
  `quota_exhausted`（带可解析的 UTC 或相对 `resets_at`）、`context_overflow`、`invalid_request` 连合成样本都没有，目前只有 `classify()` 的单元断言。
  这些都要换成原生录制或真实故障注入后重跑；本轮不做真机录制。
- **RC-33 的第二半**：原生输出里符合已知令牌模式的金丝雀应当被脱敏（规格只要求警告级）。共享套件只验证了「环境中的秘密不被端点写出」，
  没有让原生替身吐出金丝雀来检查脱敏，记为缺口。
- **RC-31 的完整时长**：缺省 3 秒窗口只证明静默期没有任何事件；规格的 60 秒需要显式 `MAC_RC31_SILENCE_S=60`，CI 不跑。
- **live 档**：真实冒烟覆盖 RC-44/45/46；RC-47（真实运行中取消与进程清退）、RC-48（真实 agent 写入 `MAC_ARTIFACTS_DIR`）和 autonomous 模式的真机验证尚未做。

## 已知限制

- （已解除）运行时按 run 的 runner 原生拉起 `dist/runners/codex.js`；账号目录与原生二进制来自宿主配置，见 [host-config.md](host-config.md)。
- 模型与强度的生效值无法回报（见上）。rollout 文件中的 `turn_context` 只回显请求；服务端改路由到其他模型时 exec 流里是否有信号，没有录到。
- exec 形态的限额错误没有录到，`quota_local_time_only` 的文本取自历史实证（app-server 形态）。
- 不支持 stdin 交互模式（`codex app-server` 可以做到，但那是另一套协议）。
- 只有 `auth` 探针；`minimal` 探针未实现，目录因此一直是 `assumed`。
- 进程树按 200 ms 轮询记录：在两次轮询之间完成「拉起并脱离」的孙进程可能漏记，最终依赖宿主的 scope 清退。
- 宿主共用的 `redact()` 把原生文本「Missing bearer or basic …」中的 `or` 当作令牌替换为 `[REDACTED]`（只是多遮了，不会泄露）。
- `codex debug models` 不接受 `--ignore-user-config`：账号 `config.toml` 中改变 provider 或目录来源的设置仍会影响目录（运行本身不受影响），由账号目录维护方负责，见「登记与启动」。
