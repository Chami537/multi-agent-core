# Antigravity 桥 fixture 索引

Runner Protocol §16.2 的 Antigravity（AGY）桥回放输入。每个场景目录含 `native.stdout`、`native.stderr`、`script.json`、`SOURCE.md`；
回放由 [`../../antigravity-native-stub.mjs`](../../antigravity-native-stub.mjs) 执行，桥通过 `MAC_CONFORMANCE_NATIVE_CMD` 拉起它，
argv 与拉起真实 `agy` 时完全相同。

原生录制全部来自 agy 1.5.20（asuka，Google 账号登录），采集于 2026-12-01，方法与脱敏见各 `SOURCE.md`。

## 场景与证据等级

| 场景 | 等级 | 对应 §16.2 必备场景 / 用途 |
|---|---|---|
| `ok_simple` | native_recording | `ok_simple`；RC-04、RC-12、RC-13 |
| `ok_tools` | native_recording | `ok_tools`（含一次失败的命令、写文件、读文件）；RC-13、RC-15 |
| `resume_turn2` | native_recording | `resume_turn2`；会话级累计用量（见 SOURCE） |
| `auth_failed` | native_recording | `auth_failed`；RC-21、RC-24 |
| `model_unavailable` | native_recording | `model_unavailable`（§13.2）；本地模型选择拒绝 |
| `cancel_midtool` | native_recording（终止时序由替身复现） | `cancel_graceful`；RC-27 |
| `quota_exhausted` | synthetic_fault | `quota_local_time_only` 的 AGY 对应（文本中没有可确定的 UTC 时刻）；RC-19 |
| `rate_limited` | synthetic_fault | `rate_limited`；RC-20 |
| `upstream_unavailable` | synthetic_fault | `upstream_unavailable`；RC-23 |
| `region_restricted` | synthetic_fault（`error` 文本取自历史样本） | `region_restricted`；RC-51 |
| `unknown_event` | synthetic_fault | `unknown_event`；RC-14 |
| `large_output` | synthetic_fault | `large_output`；RC-32 |
| `native_crash` | synthetic_fault | `native_crash`；RC-25 |
| `orphan_attempt` | synthetic_fault | `orphan_attempt`；RC-29 |
| `cancel_ignored` | synthetic_fault | `cancel_ignored`；RC-28 |

有 golden（`expected.ndjson`，比对规则见 §16.2）的是六个原生录制场景，由 `tests/runners/antigravity-adapter.test.ts` 经真实桥进程回放比对；
合成场景经真实桥进程回放，并与翻译层的结果逐类型比对。

没有 `model_switched`/`model_unreported` 之分：print 模式的流根本不报告实际模型（`init.model` 只回显 `--model` 参数），每个场景都是「未回报」。
没有 `max_turns`：print 模式没有步数上限参数。`gateway_unavailable` 只适用于声明了 gateway 组件的 runner。
限额、限速、上游故障只有合成样本：真实账号上无法安全触发，agy 对它们的确切文本没有录到。

## 模型目录

| 文件 | 来源 |
|---|---|
| `models.account.stdout` | 已登录账号的 `agy models` 的 stdout（`<id>\t<label>` 每行一个；stderr 另有一行 `Fetching available models...`），退出码 0，约 2 秒 |
| `effort.gemini-4-hydrogen.json` | `agy --model gemini-4-hydrogen --output-format json -p /effort` 的输出：本地命令报告，不建会话、零用量；`current` 是不传 `--effort` 时该家族的缺省强度 |
| `models.logged_out.stderr` | `HOME` 为空目录时 `agy models` 的输出，退出码 1 |

两条查询都要访问远端：把 `HTTPS_PROXY` 指向不可达地址后，`agy models` 报 `Error: timed out waiting for available models`（退出码 1），
`-p /effort` 报 `model gemini-4-hydrogen is not recognized`。

## `script.json`

与 Codex 替身相同：`{"steps": [...], "on_sigterm": {"from", "to", "stderr", "exit"}, "vars": {...}}`。

| op | 参数 | 行为 |
|---|---|---|
| `replay` | `from`、`to`（不含）、`delay_ms` | 回放 `native.stdout` 的行区间 |
| `stderr_replay` | — | 原样写出 `native.stderr` |
| `emit` | `line` | 输出一行（对象按 JSON 序列化） |
| `stderr` | `text` | 写 stderr |
| `sleep` | `ms` | 静默等待 |
| `hang` | — | 一直挂起，直到被信号结束 |
| `ignore_sigterm` | — | 之后忽略 SIGTERM |
| `spawn_orphan` | `detached`、`ms` | 拉起长时间运行的孙进程；`detached` 时以 setsid 脱离进程组 |
| `large_text` / `large_tool_result` | `chars`、`char` | 生成超大 `agent_response` / 超长命令与输出 |
| `kill` | `signal` | 以信号结束自身 |
| `exit` | `code` | 以退出码结束 |

`on_sigterm` 缺省以 143 退出；真实 agy 收到 SIGTERM 时先写出 `result`（`error: "interrupted"`）再以 1 退出（`cancel_midtool`）。
回放时 `<session-id>` 换成：续接时 argv 中 `--conversation` 的值；新会话时替身生成的随机 UUID（或场景的 `conversation_id`）。`<cwd>` 换成工作目录。
