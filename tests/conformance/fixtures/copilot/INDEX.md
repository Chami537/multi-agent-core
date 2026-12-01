# GitHub Copilot 桥 fixture 索引

Runner Protocol §16.2 的 Copilot 桥回放输入。每个场景目录含 `native.stdout`、`native.stderr`、`script.json`、`SOURCE.md`，录到了 `--usage-output-file` 的场景另有 `usage.json`；
回放由 [`../../copilot-native-stub.mjs`](../../copilot-native-stub.mjs) 执行，桥通过 `MAC_CONFORMANCE_NATIVE_CMD` 拉起它，argv 与拉起真实 `copilot` 时完全相同。

原生录制全部来自 GitHub Copilot CLI 1.0.117（asuka，gh CLI 登录的 `free_educational_quota` 账号），采集于 2026-12-01，方法与脱敏见各 `SOURCE.md`。
录制共消耗约 0.36 AI credits（ok_simple 0.167、resume_turn2 0.015、ok_tools 0.112、cancel_midtool 0.068；失败类录制没有模型调用）。

## 场景与证据等级

| 场景 | 等级 | 对应 §16.2 必备场景 / 用途 |
|---|---|---|
| `ok_simple` | native_recording | `ok_simple`；RC-04、RC-12、RC-13 |
| `ok_tools` | native_recording | `ok_tools`（含一次失败的命令）；RC-13、RC-15 |
| `resume_turn2` | native_recording | `resume_turn2`；会话级累计用量（见 SOURCE） |
| `auth_failed` | native_recording | `auth_failed`；RC-21、RC-24 |
| `model_unavailable` | native_recording | `model_unavailable`（§13.2）；显式选择账号不可用的模型 |
| `effort_rejected` | native_recording | Copilot 特有：`auto` 拒绝强度参数 |
| `resume_unknown` | native_recording | Copilot 特有：续接不存在的会话 |
| `cancel_midtool` | native_recording（终止时序由替身复现） | `cancel_graceful`；RC-27 |
| `quota_exhausted` | synthetic_fault | `quota_exhausted`（文本带 UTC 时刻）；RC-19 |
| `quota_local_time_only` | synthetic_fault | `quota_local_time_only`；RC-19 |
| `rate_limited` | synthetic_fault | `rate_limited`；RC-20 |
| `upstream_unavailable` | synthetic_fault | `upstream_unavailable`；RC-23 |
| `region_restricted` | synthetic_fault | `region_restricted`；RC-51 |
| `unknown_event` | synthetic_fault | `unknown_event`；RC-14 |
| `large_output` | synthetic_fault | `large_output`；RC-32 |
| `native_crash` | synthetic_fault | `native_crash`；RC-25 |
| `orphan_attempt` | synthetic_fault | `orphan_attempt`；RC-29 |
| `cancel_ignored` | synthetic_fault | `cancel_ignored`；RC-28 |

有 golden（`expected.ndjson`，比对规则见 §16.2）的是原生录制场景，由 `tests/runners/copilot-adapter.test.ts` 经真实桥进程回放比对；合成场景经真实桥进程回放，并与翻译层的结果逐类型比对。

没有 `model_unreported`：每次模型调用的 `model.call_start`、`assistant.message` 都带模型名，`auto` 路由还有 `session.auto_mode_resolved`。`model_switched` 由录制本身体现：请求 `auto`、生效 `gpt-6-luna`。
没有 `max_turns`：prompt 模式没有模型调用步数上限参数。没有 `permission_prompt`：非交互模式不会询问，桥又授予全部权限（`--allow-all`），未获批准的工具请求只会被拒绝。
`gateway_unavailable`、`service_unavailable_unattributed` 只适用于声明了 gateway 组件的 runner。限额、限速、上游故障、地区限制只有合成样本：真实账号上无法安全触发。

## 服务模式（模型目录与认证）

| 文件 | 来源 |
|---|---|
| `server.account.json` | 已登录账号上 `copilot --headless --stdio`（SDK 服务模式，Content-Length 分帧的 JSON-RPC）对 `connect`、`account.getCurrentAuth`、`models.list` 的回复，native_recording；登录名与账号标识已替换 |
| `server.logged_out.json` | 空 HOME 下的同样三次调用：`getCurrentAuth` 为 `{}`，`models.list` 为 `-32603 Not authenticated` |
| `models.paid.json` | synthetic：付费套餐形态的 `models.list` 结果（具体模型带 `supportedReasoningEfforts`、`defaultReasoningEffort`、`modelPickerCategory`、`policy`），字段取自 1.0.117 的 `schemas/api.schema.json`，模型与价位取自同一 CLI 从 CAPI 取到的目录（调试日志），`defaultReasoningEffort` 是假设值。本账号的 `models.list` 没有具体模型，录不到 |
| `version.stdout` | `copilot --version` 的输出，退出码 0，不访问网络 |

服务模式在 stdin EOF 时立即断开连接：请求必须逐个等回复，不能一次写完再关 stdin（实测第三个请求得到 `SDK connection is no longer active`）。

## `script.json`

`{"steps": [...], "exit": <自然结束的退出码，缺省 0>, "usage": <是否写 usage.json，缺省 true>, "usage_fixture": <借用哪个场景的 usage.json>, "on_sigterm": {"from", "to", "usage", "exit"}, "session_id", "vars": {...}}`。

| op | 参数 | 行为 |
|---|---|---|
| `replay` | `from`、`to`（不含）、`delay_ms` | 回放 `native.stdout` 的行区间 |
| `stderr_replay` | — | 原样写出 `native.stderr` |
| `emit` | `line` | 输出一行（对象按 JSON 序列化） |
| `stderr` | `text` | 写 stderr |
| `sleep` | `ms` | 静默等待 |
| `hang` | — | 一直挂起，直到被信号结束 |
| `ignore_sigterm` | — | 之后忽略 SIGTERM |
| `write_usage` | — | 立即把 usage.json 写到 `--usage-output-file` |
| `spawn_orphan` | `detached`、`ms` | 拉起长时间运行的孙进程；`detached` 时以 setsid 脱离进程组 |
| `large_text` / `large_tool_result` | `chars`、`char` | 生成超大 `assistant.message` / 超长命令与输出的 `bash` 工具事件 |
| `kill` | `signal` | 以信号结束自身 |
| `exit` | `code` | 以退出码结束（不写 usage.json） |

步骤走完时替身写 usage.json（`usage` 不为 `false` 时）并以 `exit` 退出；`on_sigterm` 缺省写 usage.json 并以 143 退出，与真实 copilot 相同（`cancel_midtool`）。
回放时 `<session-id>` 换成 argv 中 `--resume` 或 `--session-id` 的值（或场景的 `session_id`），`<cwd>` 换成工作目录，`<home>`、`<copilot-home>`、`<cache>` 换成 `HOME` 下的对应路径。
