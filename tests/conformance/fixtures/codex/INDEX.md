# Codex 桥 fixture 索引

Runner Protocol §16.2 的 Codex 桥回放输入。每个场景目录含 `native.stdout`、`native.stderr`、`script.json`、`SOURCE.md`；
回放由 [`../../codex-native-stub.mjs`](../../codex-native-stub.mjs) 执行，桥通过 `MAC_CONFORMANCE_NATIVE_CMD` 拉起它，
argv 与拉起真实 `codex` 时完全相同。有 golden 的场景另含 `expected.ndjson`（比对规则见 §16.2），
由 `tests/runners/codex-adapter.test.ts` 经真实桥进程回放比对。

原生录制全部来自 codex-cli 0.162.1（asuka，ChatGPT 登录），采集于 2026-12-01，方法与脱敏见各 `SOURCE.md`。

## 场景与证据等级

| 场景 | 等级 | 对应 §16.2 必备场景 / 用途 |
|---|---|---|
| `ok_simple` | native_recording | `ok_simple`；RC-04、RC-12、RC-13 |
| `ok_tools` | native_recording | `ok_tools`（含一次工具失败）；RC-13 |
| `resume_turn2` | native_recording | `resume_turn2`；会话级累计用量（见 SOURCE） |
| `auth_failed` | native_recording | `auth_failed`；RC-21、RC-24 |
| `model_unavailable` | native_recording | `model_unavailable`（§13.2）；结构化 `model_not_found` |
| `cancel_midtool` | native_recording（终止时序由替身复现） | `cancel_graceful`；RC-27 |
| `reasoning_summary` | native_recording | `reasoning` 项的形态（只在配置推理摘要时出现） |
| `quota_local_time_only` | synthetic_fault | `quota_local_time_only`；RC-19 |
| `rate_limited` | synthetic_fault | `rate_limited`；RC-20 |
| `upstream_unavailable` | synthetic_fault | `upstream_unavailable`；RC-23 |
| `region_restricted` | synthetic_fault | `region_restricted`；RC-51 |
| `unknown_event` | synthetic_fault | `unknown_event`；RC-14 |
| `large_output` | synthetic_fault | `large_output`；RC-32 |
| `native_crash` | synthetic_fault | `native_crash`；RC-25 |
| `orphan_attempt` | synthetic_fault | `orphan_attempt`；RC-29 |
| `cancel_ignored` | synthetic_fault | `cancel_ignored`；RC-28 |

没有 `model_switched`/`model_unreported`：exec 的 JSONL 流根本不报告模型（`model_reporting: none`），每个场景都是「未回报」。
没有 `quota_exhausted`（结构化重置时间）：exec 形态的限额行没有录到，不臆造结构化字段。
没有 `max_turns`：exec 没有步数上限参数。`gateway_unavailable` 只适用于声明了 gateway 组件的 runner。

## 模型目录

`catalog.account.json` 与 `catalog.bundled.json` 是 `codex debug models` 的输出（只保留桥读取的字段）：
前者来自已登录账号的 `CODEX_HOME`（原生缓存的远端目录），后者来自空的 `CODEX_HOME`（二进制内置目录）。
两者的模型集合不同（后者多出 `gpt-5.5` 和隐藏的 `gpt-daybreak-*`，没有 `gpt-6.1-terra`），说明目录随账号而变，必须按账号查询。

## `script.json`

与 Claude 替身相同：`{"steps": [...], "on_sigterm": {"from", "to", "exit"}, "vars": {...}}`。

| op | 参数 | 行为 |
|---|---|---|
| `replay` | `from`、`to`（不含）、`delay_ms` | 回放 `native.stdout` 的行区间 |
| `emit` | `line` | 输出一行（对象按 JSON 序列化） |
| `stderr` | `text` | 写 stderr |
| `sleep` | `ms` | 静默等待 |
| `hang` | — | 一直挂起，直到被信号结束 |
| `ignore_sigterm` | — | 之后忽略 SIGTERM |
| `spawn_orphan` | `detached`、`ms` | 拉起长时间运行的孙进程；`detached` 时以 setsid 脱离进程组 |
| `large_text` / `large_tool_result` | `chars`、`char` | 生成超大 `agent_message` / 超长命令与输出 |
| `kill` | `signal` | 以信号结束自身 |
| `exit` | `code` | 以退出码结束 |

`on_sigterm` 缺省以 143 退出；真实 codex 收到 SIGTERM 以 0 退出（`cancel_midtool` 的 `on_sigterm.exit` 为 0）。
回放时 `<session-id>` 换成：resume 时 argv 中 `-` 之前的会话 ID；新会话时替身生成的随机 UUID（或场景的 `thread_id`）。`<cwd>` 换成工作目录。

桥把 `run.start.conformance.scenario` 原样放进替身环境变量 `MAC_CONFORMANCE_SCENARIO`（JSON）：字符串是场景目录名；
对象可以带 `fixture`，并覆盖 `steps`、`on_sigterm`、`vars`、`thread_id`。没有场景时，`exec resume` 回放 `resume_turn2`，否则回放 `ok_simple`。

替身自身的前置选项：`--stub-launch-log <file>` 每次 `exec` 启动追加一行 `{argv, prompt, cwd, env}`（`env` 只记变量名），
`debug models` 追加 `{catalog, env}`，`spawn_orphan` 追加 `{orphan, detached}`；`--stub-crash <code>` 启动后立即以该码退出；
`--stub-auth logged_out|garbled` 控制 `login status`；`--stub-version <text|none>` 控制 `--version`；
`--stub-catalog account|bundled|none` 选择 `debug models` 的目录（`none` 时以 1 退出）。
