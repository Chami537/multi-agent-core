# Antigravity CLI 桥（Phase 2b）

Runner Protocol 0.2 的 Antigravity（AGY）适配器：`dist/runners/antigravity.js`（源码 `src/runners/antigravity.ts` 驱动，`src/runners/antigravity-map.ts` 纯翻译，
进程与会话层 `src/runners/bridge.ts` 与 Claude、Codex 桥共用，本单没有改动它）。每个运行会话驱动一个 `agy` print 模式进程，输入输出都是 stream-json。
下面每一项声明都以原生录制或原生二进制为证据，录制样本见 [`tests/conformance/fixtures/antigravity/`](../tests/conformance/fixtures/antigravity/INDEX.md)
（agy 1.5.20，asuka，2026-12-01）。本文是附录 B「Antigravity」一列的实现核实结果；与附录 B 初稿不同的结论见文末「对附录 B 的修正」。

## 登记与启动

```json
{ "id": "antigravity", "kind": "real",
  "command": ["<node>", "<artifact>/dist/runners/antigravity.js", "--mac-runner", "--agy-bin", "<agy 可执行文件绝对路径>"],
  "accounts": [{ "id": "agy-a", "home": "<账号目录：其下的 .gemini/antigravity-cli 存放该账号凭证>", "secret_env": [] }] }
```

| 桥参数 | 缺省 | 说明 |
|---|---|---|
| `--agy-bin <path>` | `agy`（按 PATH 查找） | agy 是单个 Go 静态二进制（约 280 MB），没有包装进程 |
| `--pass-env <NAME>` | — | 可重复。登记项 `secret_env` 中原生工具需要的额外变量（比如改用 `GEMINI_API_KEY` 时） |
| `--tier <model>=<low\|mid\|high>` | — | 可重复。给目录中的模型家族指定 runner 缺省档位，覆盖下面的家族规则，也可以让没有规则的家族进入目录 |

原生命令固定为：

```
agy --input-format stream-json --output-format stream-json --dangerously-skip-permissions --disable-slash-commands
    --settings '{"toolPermission":"always-proceed","agentMode":"auto","artifactReviewPolicy":"always-proceed","allowNonWorkspaceAccess":true,"enableTerminalSandbox":false}'
    --model <model.id> [--effort <native>] [--conversation <resume.token>]
```

stdin 是一行 `{"event":"user","message":{"role":"user","content":"<prompt 或 resume.input.text>"}}`，随后关闭。agy 为每条 user 消息跑一轮，stdin EOF 后退出。

- **prompt 走 stdin**：`-p` 只接受参数形式的 prompt（`-p -` 会把 `-` 当成 prompt），900 KiB 放不进一个 argv 字符串（MAX_ARG_STRLEN）。
  stream-json 输入的消息形态是从报错中逐步确认的（缺 `event` 字段、`message` 必须是对象）；900 KiB 的单行经实测能被完整读取。
  stdin 里没有 user 消息时 agy 以 0 退出且没有 `result` 行，桥按 `runner_crash` 处理。
- **不继承本地缺省**：模型与强度每次都显式传。录制账号的 `settings.json` 写着 `"model": "Gemini 4 Hydrogen (XHigh)"`，实测（`-p /model`、`-p /effort` 本地报告）：
  `--model gemini-4-hydrogen` 不带 `--effort` 时解析为 `gemini-4-hydrogen-high`，即使 `--settings` 把 `model` 改成 Low 也一样，所以强度 `default` 落到家族的原生缺省（high），
  不是本机设置。权限与模式相关的设置用 `--settings` 按会话覆盖（不写回文件）；`--settings` 拒绝未知键与非法值，键名与取值都经过实测。
- **`--disable-slash-commands`**：print 模式会把以 `/` 开头的 prompt 当作本地命令执行（`/model`、`/config`、`/usage` 等），任务文本不应被这样解释。
- **权限全开**：`--dangerously-skip-permissions` 加 `toolPermission: always-proceed`，与 Claude 桥的 `bypassPermissions`、Codex 桥的 `danger-full-access` 理由相同（§12.3 的威胁模型）。
  `allowNonWorkspaceAccess: true` 让 agent 能写工作区外的 `MAC_ARTIFACTS_DIR`（live smoke 中 shell 工具写入了工作区外的产物目录）。
- **账号目录映射为 `HOME`**：agy 把凭证与状态放在 `$HOME/.gemini/antigravity-cli`（OAuth 令牌是其中的文件，不走系统钥匙串），主命令没有其他重定位方式
  （`--gemini-dir`、`--app-data-dir` 只属于 `agy acp`，主命令报 `flags provided but not defined`；二进制中也没有对应的环境变量）。所以 `MAC_ACCOUNT_HOME` 作为原生进程的 `HOME`，
  `capabilities.account.status` 看 `<home>/.gemini/antigravity-cli` 是否存在。副作用见「已知偏差」。
- 传给原生工具的环境是白名单：PATH/HOME/语言/时区、git 配置注入变量、代理与证书变量，加上 `MAC_RUN_ID`、`MAC_ARTIFACTS_DIR`、`TMPDIR=scratch_dir`
  和 `AGY_CLI_DISABLE_AUTO_UPDATE=1`；`MAC_*` 控制变量、`GEMINI_API_KEY`、`AGY_LLM_GATEWAY_URL` 这类会改变凭证或路由的变量一律不传，需要时用 `--pass-env` 显式登记。
- `AGY_CLI_DISABLE_AUTO_UPDATE` 取自二进制字符串，用来避免运行中自更新；它是否生效没有观察到（两次对照都落在更新器「15 分钟内已检查」的快速路径上），属于无害的预防措施。

## 能力声明与依据

| 字段 | 值 | 依据 |
|---|---|---|
| `models`、`catalog` | `source: native_query`，`availability: assumed` | 见下节「模型目录与 tier」 |
| `interaction` | `modes: [autonomous, interactive]`，`input: resume`，不占槽 | `--conversation <id>` 续接同一会话（`resume_turn2`：`init.conversation_id` 不变，`step_index` 接着编号，`result.num_turns` 为 2）。流中没有「对话结束」信号，交互 run 的每一轮都以 `awaiting_input` 结束，`resume_token` 就是 `conversation_id` |
| `model_reporting` | `none` | `init.model` 原样回显 `--model` 参数（`--model gemini-4-hydrogen --effort low` 时为 `gemini-4-hydrogen`），之后没有任何一行包含模型名，不算证据 |
| `effort_reporting` | `none` | 同上；`-p /model`、`-p /effort` 只是 CLI 本地解析的结果，不是运行回报 |
| 强度映射 | `default→不传 --effort`，`low/medium/high/xhigh→同名 --effort` | 见下节；`--effort` 本身还接受 `max`，但 gemini-4-hydrogen 没有这一档（`has no "max" effort`），不列 |
| `usage` | `streaming: true`，`final_receipt: exact`，`fields: [input, output, cache_read]`，`native_cost: false` | 每个 `agent_response` 步骤的 DONE 带该次模型调用的 `usage`，桥逐次累加成流式快照；`result.usage` 是精确回执。没有缓存写入计数，没有费用 |
| `limits.max_steps` | `false` | print 模式没有步数上限参数（`--print-timeout` 是时长）。步数可数（见「用量口径」），但桥不靠取消来模拟上限 |
| `read_only.enforceable`、`forbidden_enforcement` | `false`、`[]` | 桥固定权限全开；`--sandbox`（终端限制）未经 RC-42/43 的绕过测试，不声明 |
| `cancel` | `control_message: true`，`grace_s: 10` | 收到 SIGTERM 的 agy 0.71 秒内写出 `result`（`error: "interrupted"`）并以 1 退出，工具命令随之结束（`cancel_midtool`） |
| `raw_capture` | `true` | `MAC_RAW_FD=3` 时原生 stdout/stderr 字节写入 fd 3 |
| `events` | `reasoning: false`，`file_changes: false` | print 模式只给 `thinking_tokens` 计数，从不输出思考内容（`showThinking: true` 时也没有）；文件变化只能从工具调用看到，作为 `write`/`edit` 类 `tool.call` 回报 |
| `probe` | `levels: [auth]`，`components: [auth]` | `agy models` 需要账号凭证、不建会话、不计费：已登录时退出码 0 列出模型；未登录时 `Error: Please sign in to view available models`、退出码 1 |
| `conformance` | `native_override: true`，`scenarios: true` | 场景值原样放入原生替身的 `MAC_CONFORMANCE_SCENARIO` |

## 模型目录与 tier（与 A1 策略表的衔接）

- **原生目录是「家族 × 强度」**：`agy models` 每行 `<id>\t<label>`，比如 `gemini-4-hydrogen-low  Gemini 4 Hydrogen (Low)`，四档各一个 ID。
  实测 `--model gemini-4-hydrogen --effort low` 与 `--model gemini-4-hydrogen-low` 解析到同一模型，带后缀的 ID 再配不一致的 `--effort` 会被拒（`conflicts with --effort=high`）。
  所以桥按后缀把它们折叠成一个模型 `gemini-4-hydrogen`，`efforts` 为 `default` 加目录中出现的档位，映射到 `--effort`；这样请求的强度不会被模型 ID 悄悄改写（§6.3 规则 2 的单射）。
  没有强度后缀的 ID 作为单独的模型，只有 `default`。
- **`default_effort`** 取自 `agy --model <家族> --output-format json -p /effort` 的 `command.data.current`（本地命令报告，不建会话、零用量）。查询失败时为 `default`，并写入 `catalog.note`。
- **目录查询要访问远端**：`agy models` 约 2–4 秒，每个家族的 `/effort` 约 4–5 秒；把代理指向不可达地址后两者都失败（`timed out waiting for available models`）。
  §7 要求 validate 5 秒内返回且不访问原生网络服务，所以：
  - `capabilities` 做真实查询（每个会话一次；整个查询共用 25 秒预算，`/effort` 放不进剩余时间的家族缺省强度记为未知），查到目录时写成账号目录下的快照
    `<home>/.mac-runner/antigravity-catalog/<内容散列>.json`。每份不同的目录是一个代际、各占一个文件，后来的刷新不覆盖先前的代际（同一内容再查到只更新时间）。
    快照绑定原生版本与 `--tier` 登记；版本或登记不同就当作没有快照。查询失败不写快照，先前的代际都保留；
  - `validate` 从不查询原生工具。本会话声明过目录时按**本会话声明的那一代**判断（RC-08）：别的会话刷新出的新模型不会被这个会话放行，别的会话刷新掉的模型
    也不会被收回；本会话查询失败时它什么都不接受。还没调用过 capabilities 的会话按最新一代判断；
  - `run.start` 读该绑定下的全部代际，**任一代接受即接受**；没有任何代际时才做一次真实查询（它本来就要访问网络，时限 30 秒）。validate 判断所依据的代际一定在其中，
    所以 validate 接受的组合 `run.start` 一定接受，不论两次调用之间有没有别的会话成功刷新（§7、RC-09）。所有代际都拒绝时按最新一代报告违规。
    已从最新目录移除的模型因此仍会被接受，原生运行时以 `model_unavailable` 失败（见已知偏差 1）。
    账号从未查询过 capabilities（或原生版本已变）时，validate 对任何模型报 `MODEL_UNKNOWN`，并说明原因。
  查询失败时 `models` 为空、`catalog.note` 说明原因，不编造目录；未登录时不再做 `/effort` 查询。
- **tier 是 runner 缺省档位（A1 中的 `tier_source: runner_default`）**：`gemini-<版本>-hydrogen` 为 `high`。原生目录不带任何档次说明，这一档是判断：
  它是该账号唯一提供的模型家族，也是 agy 的缺省主模型，并提供到 `xhigh` 的强度。没有规则的家族不进入目录，直到登记项用 `--tier` 给出；实例配置仍可按 A1 覆盖。
  `preferred_for_tier` 属于实例配置，桥不声明。
- 桥本身不选模型、不选强度：模型与强度只来自 `run.start`，A1 策略对它们的约束由宿主执行（受控模型不允许 `default` 强度）。

## 事件映射

| 原生行 | 协议事件 |
|---|---|
| `init` | `session.started`（`native_session_id = conversation_id`）；第一行不是它时（认证、模型选择失败只有一行 `result`）以 `null` 开始 |
| `step_update` `user_input` | 不发事件（记下本段已开始一轮） |
| `step_update` `agent_response` | ACTIVE 的 `text_delta` 按 `step_index` 拼接；DONE 时有正文则发 `message`（`final` 恒为 `false`，本轮最后一条以 `run.finished.final_message` 为准），带 `usage` 则步数加 1 并发累计 `usage` |
| `step_update` `system_message` | 有正文时发 `message`（`role: system`）；录到的只有续接段开头的一个无正文 DONE |
| `step_update` `tool` ACTIVE / DONE | `tool.call`（`call_id = step_<index>`，`tool = tool_name`，`input = tool_info.parameters`）/ `tool.result`（`run_command` 的退出码取自输出中的 `Command exited with code N.`，非 0 为 `error`；`duration_ms` 取原生 `duration_seconds`） |
| `result` | 有 `user_input` 时发 `turn.completed`（`SUCCESS→end_turn`，否则 `other`），并结清用量与结局 |
| 同一 `step_index` 重复的 DONE | 不重复计数（续接时观察到过重复输出） |
| 其他顶层事件、未知步骤类型、非 JSON 行 | `native.unknown`（步骤记为 `step/<type>`，同一步骤只报一次） |

工具种类按 `init.tools` 中的名字归类：`run_command` 等为 `shell`，`read_file`/`view_file`/`list_dir` 为 `read`，`write_file`/`write_to_file` 为 `write`，
`replace_file_content` 等为 `edit`，`grep_search`/`find_by_name`/`search_web` 为 `search`，浏览器读取与 URL 为 `fetch`，`call_mcp_tool` 为 `mcp`，子代理为 `task`，其余 `other`。

结局：取消为 `cancelled`（即使 agy 写出了 `interrupted` 的 `result` 并以 1 退出）；`result.status` 为 `SUCCESS` 为 `completed`（交互 run 为 `awaiting_input`），即使退出码不为 0；
`ERROR` 为 `failed` 并按 `result.error` 分类；没有 `result` 就退出为 `runner_crash`；原生无法启动为 `runner_internal`。
`work_started` 在第一段非空助手正文（即使该步骤还没到 DONE、原生随后崩溃）或第一次工具调用之后为 `true`。

## 用量口径

- **原值**：`input_tokens` 不含缓存命中（命中单列为 `cache_read_tokens`，`cache_in_input: false`），`output_tokens` 含思考（`total_tokens = input + output` 在每份录制中成立；
  `PONG7` 探查里正文约 4 个 token、`output_tokens` 17、`thinking_tokens` 13）。`thinking_tokens` 原样放入 `extra`，不另加。`cache_write_tokens` 恒为 `null`（原生不提供，`fields` 不含它）。
- **流式快照**：每个 `agent_response` DONE 的 `usage` 是那一次模型调用的计数；桥把本段各步骤相加，发 `usage` 事件（`completeness: partial`，
  `basis: {native_scope: segment, cache_in_input: false, source: step_update.usage}`，`steps` 为已完成的调用数）。
  计时从 `session.started` 开始：原生若长时间没有新的计数（慢工具、长生成），桥每 25 秒重发最后一条快照，满足 RC-37 的「至少每 30 秒一次」。
  第一次调用结束之前重发的是空快照——计数全为 `null`、`steps: 0`、`completeness: unknown`、`basis.source: null`，如实表示「还没有计数」，不编造数值。
  数值不变的 `usage` 不计入活动（§10.2），所以不会掩盖无输出（见已知偏差 8）。
- **结束回执取 `result.usage`**：它是**原生会话**的累计——同一次调用内是本轮各步骤之和（`ok_tools`：input 19000 = 10031+2323+2210+2229+2207），
  `--conversation` 续接时是整个会话的累计（`resume_turn2`：25777 = 19000 + 本段 6777），`num_turns`、`duration_seconds` 也跨段累计。
  所以 `basis.native_scope` 为 `session`，`native_cumulative` 给出原值；新会话（`resume` 为 `null`）直接取累计值，续接段按 §11.1 规则 4 计算「本段 = 累计 − `usage_baseline`」：
  基线为 `null`、某项缺失、计数回退（列入 `extra.usage_reset`）或会话 ID 与 token 不同，相应项为 `null`、`completeness: unknown`，从不出现负数。
  `cache_write_tokens` 两侧恒为 `null`，所以续接段回执总是 `unknown`（三项差值照常给出，见已知偏差 4）。
  实测本段的差值与本段流式快照之和完全相等，所以回执不会小于最后一条 `usage` 事件（规则 5）。
- **取消**：agy 收到 SIGTERM 会写出带累计用量的 `result`，回执照上计算，`completeness: partial`。原生在写出 `result` 之前被 SIGKILL 时没有累计值可用，
  回执就是本段流式快照之和（`segment` 口径、`partial`），而不是 0 或 `null`。
- **会话建立前就失败**（认证、模型选择）：`result.conversation_id` 为空、`usage` 全零。这是原生明说「没有发生模型调用」，回执记为 `segment` 口径的 0、`exact`，`native_cumulative: null`。
- `steps` 为本段完成的模型调用数（`agent_response` DONE 带 `usage` 的个数），`turns` 为本段的 `result` 轮数。

## 错误分类

`result.error` 是唯一的失败报告。远端错误保留 Google API 的 `STATUS (code NNN): message` 形态（历史样本：`FAILED_PRECONDITION (code 400): User location is not supported for the API use.`），
本地失败是纯文本（`authentication failed or timed out`、`invalid model selection (...)`）。先看状态名，再看 HTTP 码，文本只作兜底，并在 `evidence.classified_by` 中注明；
`error` 什么都没说明时才参考 stderr（未登录时 stderr 为 `Error: authentication required. Run 'agy' to log in, then retry.`）。

| 原生证据 | `code` |
|---|---|
| 文本为地区限制（`location is not supported` 等，即使是 400） | `region_restricted`（不触发认证修复） |
| 文本为上下文超长（`exceeds the maximum number of tokens` 等） | `context_overflow` |
| `RESOURCE_EXHAUSTED` 且文本说额度耗尽（`exhausted your quota` 等） | `quota_exhausted`（`resets_at` 只取带时区的时间戳或相对时长，否则 `null`） |
| `RESOURCE_EXHAUSTED` 其他 | `rate_limited`（结构化；只取文本中明说的等待时长） |
| `NOT_FOUND` 且提到 model | `model_unavailable`（结构化） |
| `UNAUTHENTICATED` / `UNAVAILABLE` / `INVALID_ARGUMENT` | `auth_failed` / `upstream_unavailable` / `invalid_request`（结构化） |
| 401/403、429、500–504、404+model、400/413 | 同 Codex 桥（按 HTTP 码）；桥不经本机网关，从不报 `gateway_unavailable` |
| `invalid model selection`：`not recognized as a known model` | `model_unavailable`（本地目录中没有该模型） |
| `invalid model selection`：家族没有该强度、后缀与 `--effort` 冲突 | `invalid_request` |
| `prepaid balance is insufficient` 等额度文本 | `quota_exhausted` |
| `authentication failed/required`、`Please sign in` | `auth_failed`（`text_pattern`） |
| 没有 `result` 就退出 | `runner_crash`（附退出码或信号与 stderr 尾部） |
| 原生无法启动、其他无法识别的失败 | `runner_internal` |

认证失败的形态取决于 stdin：经管道交付 prompt（桥总是如此）时 agy 不到 1 秒就以 1 退出（`auth_failed` 录制）；stdin 为 `/dev/null` 的文本 print 模式则会在 stderr 打印 OAuth 登录 URL 并等待授权码 60 秒。
桥自己的本地查询（`--version`、`models`、`/effort`）也给一个空管道作 stdin，未登录时同样立即失败。

## 取消与进程清退

与 Claude、Codex 桥相同（同一份 `bridge.ts`）：`run.cancel`、SIGTERM、stdin EOF 走同一条路径；向原生发 SIGTERM，到 `grace_s − 0.7` 秒仍未退出就对原生及其整棵进程树发 SIGKILL，
然后发出唯一一条 `run.finished`（`cancelled`）并以 0 退出。agy 以独立会话（setsid）运行 shell 命令；实测 SIGTERM 后它自己结束了该命令，没有遗留进程，也没有观察到其他常驻子进程。
桥每 200 ms 按父进程号记录原生后代，结束前清掉仍存活的进程。

## 一致性子集（离线样本模式）

`tests/conformance/antigravity-phase1.test.ts` 用 `AntigravityRunnerAdapter` 原样运行共享的 Phase 1 套件，原生工具由回放替身代替。

| 用例 | 结果 |
|---|---|
| RC-01–RC-07/08/09、`-32006`、RC-10、RC-12、RC-24、RC-25、RC-26、RC-27/28/30/36、RC-31、RC-33、RC-34、RC-54，以及 RC-04 | 共享用例直接通过。取消用例等待的流式 `usage` 来自第一次模型调用；RC-30 的 stdin EOF 分支只对 `input: stdin` 生效，由下面的桥进程用例另测 |
| RC-38、RC-40 | 不适用（`input` 不是 stdin；未声明 `max_steps`），跳过 |
| RC-15 & RC-37 | 共享用例写死了 fake 的数值（`cache_read` 为 `null`、`source` 为 `null`）；以 AGY 版本替代（逐次调用的流式快照单调、段口径，回执精确、会话口径且不小于最后一条快照） |
| RC-16/17/18 | 共享用例要求场景产生 `model.changed`；agy 不报告模型，以 AGY 版本替代（不发 `model.changed`，生效值恒为 `null`，不抄 `init.model`） |
| RC-39 | 共享用例要求续接段以 `completed` 结束、缓存计数为 `null`；以 AGY 版本替代（`awaiting_input`，会话级基线的四种情形） |

AGY 特有场景（同一文件）：SIGTERM 后 agy 写出 `interrupted` 结果仍判 `cancelled` 并保留部分用量；validate 依据快照拒绝家族没有的强度与带后缀的原生 ID；会话建立前失败的零用量。

`tests/runners/antigravity-adapter.test.ts` 另外覆盖：目录折叠、缺省强度与 tier 规则，快照的读写与「validate 不查询原生」，六份原生录制经真实桥进程的 golden 比对（RC-13），
九个合成故障经真实桥进程回放（RC-14、19、20、23、25、28、29、32、51），Google 状态名分类，原生看到的 argv、stdin 消息、cwd、`HOME` 与环境白名单，
取消的三种触发方式与进程清退（RC-27–30），孙进程清理（RC-29），fd 3 原始输出（RC-41），probe（RC-10），拉起失败；
以及 2026-12-01 审查（AGY-F01–F06）的回归用例：快照刷新失败与目录增减下 validate 与 `run.start` 的一致性（RC-08/09，含复审残留探针：validate 之后另一会话成功刷新移除该模型）、助手正文之后 DONE 之前崩溃（RC-24/25）、
慢目录的总时限（RC-34）、首次调用结束前、后各静默 31.5 秒的 30 秒快照边界（RC-37，含复审残留探针）、非法重置日期与续接段 `cache_write` 为 `null` 的回执。还有默认跳过的真实冒烟测试：

```sh
MAC_AGY_LIVE=1 [MAC_AGY_BIN=<agy>] [MAC_AGY_LIVE_GEMINI=<账号的 .gemini 目录>] \
  npx vitest run tests/runners/antigravity-adapter.test.ts -t "live smoke"
```

它用临时账号目录（其中 `.gemini` 链接到真实目录，快照不落到真实 HOME）做 auth 探针和真实目录查询，然后用目录里的 `low` 强度做一次带 shell 工具的交互轮次
（工具把文件写进工作区外的 `MAC_ARTIFACTS_DIR`，RC-48）和一次续接轮次，都是极小的计费调用（RC-44/45/46），并检查续接段用量 = 累计 − 基线 = 本段流式快照之和。
2026-12-01 在 asuka 上通过（gemini-4-hydrogen，low，30.7 秒）。

### 已知覆盖缺口与 Phase 3 验收前待补项

- **原生录制（§16.8）**：错误类样本中只有 `auth_failed`、`model_unavailable` 是原生录制；`quota_exhausted`、`rate_limited`、`upstream_unavailable`、`region_restricted`
  是 `synthetic_fault`（地区错误的文本来自 Phase 0 历史样本，其余文本来自二进制字符串或 Gemini API 惯例）。agy 对远端错误的确切 `result` 形态没有录到，换成原生录制或真实故障注入后要重跑。
- **RC-33 的第二半**：原生输出里符合已知令牌模式的金丝雀应当被脱敏，共享套件只验证了「环境中的秘密不被端点写出」，记为缺口。
- **live 档**：RC-47（真实运行中取消与进程清退）与 autonomous 模式的真机验证尚未做；取消的原生行为只有一次手工录制（`cancel_midtool`）。
- 真实 `capabilities` 约 9 秒（两次远端查询）：在 30 秒时限内，但超过一致性辅助函数 `rpc()` 的 5 秒等待，live smoke 为这一次调用单独等待；对真实原生跑 RC-34 时要注意。

2026-12-01 审查列出、本轮未补的缺口（Phase 3 验收前补齐）：

- **RC-35**：没有 `permission_prompt` 样本；print 模式下 `ask_question`、`ask_permission` 是否阻塞未验证（另见已知偏差 7）。
- **RC-33**：环境金丝雀与 fd 3 白名单有覆盖；原生输出中已知令牌模式的脱敏未覆盖（同上）。
- **RC-19/20/23/51**：远端错误只有合成样本；没有独立的本地时钟回放，`retry_after_s` 只有分类单测，达不到 Phase 3 的严格证据要求。
- **RC-13**：六份原生 golden 有覆盖，但没有对所有事件 `data` 字段的通用严格 schema 校验。
- **RC-28/29**：有宿主进程组与已追踪后代的清理证据；没有容器或 cgroup 清空的证明，也没有「快速脱离的孙进程」和「TERM 送达整个原生进程组」的断言（共享 `bridge.ts` 只向原生 pid 发 TERM）。
- **RC-53**：缺运行期加载可执行代码的 artifact/解释器边界检查。
- **RC-54**：两个账号只换了 `MAC_ACCOUNT_ID`，共用同一 home 和配置，没有证明配置不同的账号之间的不变量。
- **RC-44–48（live）**：计费的真实冒烟只有作者自测记录，没有独立复验；本轮修改后（续接段回执改为 `unknown`、usage 重发、目录预算）也未重跑；RC-47 真实取消与 autonomous 模式仍未验证。

## 已知偏差（AGY 与 Runner Protocol 0.2 不完全契合处，未改协议）

1. **validate 依赖跨进程的目录快照**。§7 要求 validate 无副作用、不访问原生网络服务；AGY 的目录只能远端查询，所以桥在 `capabilities` 时把目录写进账号目录
   （`<home>/.mac-runner/antigravity-catalog/`，每个代际一个文件），validate 只读它。由此：(a) 端点会在账号目录里写自己的文件，每份不同的目录一个，不清理；
   (b) 宿主若从未对该账号调用 capabilities，validate 会拒绝所有模型；(c) validate 的结论跟随本会话（或最近一次）成功的 capabilities，而不是当下的远端目录；
   (d) 原生升级后旧快照作废，要重新调用 capabilities。宿主按 §6.1 在实例启动时调用 capabilities，正常流程不受影响。
   (e) 为了让 validate 接受的组合在 `run.start` 一定被接受（§7），`run.start` 接受任一代际接受的组合，所以远端目录移除某个模型后，`run.start` 仍接受它，
   失败推迟到原生运行时（`model_unavailable`，`failed`、未开始工作），而不是 `-32005`。
2. **账号目录即原生 `HOME`**。agent 的 shell 命令看到的 `HOME` 是账号目录：其中的 `.gitconfig`、ssh 密钥等会生效，用户真实 HOME 中的不会。宿主应把 git 身份经
   `GIT_CONFIG_*` 注入（已在白名单中），账号目录中不要放与 agent 无关的凭证。
3. **流式快照与回执的口径不同**：流式 `usage` 为 `segment` 口径（逐次调用之和），回执为 `session` 口径（`result.usage` 减基线）。续接段基线缺失时回执四项为 `null`、
   `unknown`，而此前的流式快照有数值——规则 4 要求如此，规则 5「回执不小于最后一条 usage」对 `null` 无从比较。宿主以回执为准。
4. **续接段回执恒为 `unknown`**：`cache_write_tokens` 恒为 `null` 且不在 `usage.fields` 中，而 §11.1 规则 4 对四项一律要求「当前值或基线为 `null` 时 `completeness: unknown`」，
   协议没有按 `usage.fields` 豁免的条款，桥按字面执行（与 Codex 桥相同）。所以续接段即使输入、输出、缓存读取三项都减得干净，回执也是 `unknown`；三项差值照常给出，
   `cache_write_tokens` 为 `null`。宿主若要据此记账，应读三项原值而不是 `completeness`。若要让「原生不提供、未声明的计数」不影响 `completeness`，须先修订协议（规则 4 增加例外），桥再跟进。
5. **会话建立前失败的零用量记为 `exact`**：原生 `result` 明确给出零计数且 `conversation_id` 为空，桥把它当作「本段没有模型调用」的精确回执，而不是 `unknown`。
6. **tier 是判断而非原生证据**：原生目录没有档次信息，`gemini-*-hydrogen → high` 需主管确认；实例配置可覆盖。
7. **`permission_blocked` 不会出现**：桥授予全部工具权限；print 模式下 agent 调用 `ask_question` 一类交互工具会怎样没有验证。
8. **原生静默期间仍有定时 `usage`**：agy 只在调用结束时给计数，为满足 RC-37 桥从 `session.started` 起每 25 秒重发快照（首个调用结束前为空快照）。
   RC-31 只禁止「计入活动」的事件，数值不变的 `usage` 不计入活动（§10.2），所以两者都满足；但共享 RC-31 用例断言「静默期间没有任何事件」，比规格严：
   缺省 3 秒窗口照常通过，`MAC_RC31_SILENCE_S` 设到 25 秒以上时会看到这些重发。

## 对附录 B 的修正（初稿 → 实测）

| 项 | 初稿 | 实测 |
|---|---|---|
| 接入形态 / 原生事件来源 | 待调研 | `agy` print 模式，stream-json 输入输出：`init`、`step_update`、`result` |
| 用量流式 | 预期不可以 | 可以：每次模型调用的 DONE 步骤带用量 |
| 实际模型回报 | 预期没有 | 确实没有（`init.model` 只是回显） |
| 强度控制与回报 | 预期没有，只声明 `default` | 有控制（`--effort low/medium/high/xhigh`，缺省 high），没有回报 |
| 交互输入 | 预期为 `none` | `resume`（`--conversation <id>`） |
| 模型目录来源 | 读不到配置，用 `static` 或 `config` | 可以查询（`agy models`，远端），`native_query`，并以快照服务 validate |
| 账号隔离 | 同左，待核实 | 只能经 `HOME` 隔离（`$HOME/.gemini/antigravity-cli`） |
| 错误形态 | 地区错误 400、认证有 `provider-auth-required` | 地区错误文本沿用；`provider-auth-required` 是 Cezar 的事件，agy 自身只给 `authentication failed or timed out` 文本 |

## 已知限制

- 运行时（`src/core/runtime.ts`）仍固定拉起 fake runner；把 antigravity 登记项接入调度不在本单范围内。
- 模型与强度的生效值无法回报（见上）；服务端改路由到其他模型时流里是否有信号，没有录到。
- 不支持 stdin 交互模式：多行 stream-json 输入能在同一进程内连续跑多轮，`agy acp` 也提供会话协议，但都没有实现。
- 只有 `auth` 探针；`minimal` 探针未实现，目录因此一直是 `assumed`。不计费的 `-p /usage` 能给出各额度窗口与重置时间，桥目前没有用它。
- 进程树按 200 ms 轮询记录：在两次轮询之间完成「拉起并脱离」的孙进程可能漏记，最终依赖宿主的 scope 清退。
