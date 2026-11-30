# Claude 桥 fixture 索引

Runner Protocol §16.2 的 Claude 桥回放输入。每个场景目录含 `native.stdout`、`native.stderr`、`script.json`、`SOURCE.md`；
回放由 [`../../claude-native-stub.mjs`](../../claude-native-stub.mjs) 执行，桥通过 `MAC_CONFORMANCE_NATIVE_CMD` 拉起它，
argv 与拉起真实 `claude` 时完全相同。有 golden 的场景另含 `expected.ndjson`（期望的归一化事件序列，不确定字段写成 `"<any>"`，
比对规则见 §16.2），由 `tests/runners/claude-adapter.test.ts` 经真实桥进程回放比对。

原生录制全部来自 Claude Code 2.1.310，采集于 2026-11-30，方法与脱敏见各 `SOURCE.md`。

## 场景与证据等级

| 场景 | 等级 | 对应 §16.2 必备场景 / 用途 |
|---|---|---|
| `ok_simple` | native_recording | `ok_simple`；RC-04、RC-12、RC-13 |
| `ok_tools` | native_recording | `ok_tools`（含一次工具失败）；RC-13、`usage-stream` |
| `resume_turn2` | native_recording | `resume_turn2`；用量作用域（见 SOURCE） |
| `auth_failed` | native_recording | `auth_failed`；RC-21、RC-24 |
| `model_unavailable` | native_recording | `model_unavailable`（§13.2）；init.model 不是生效证据 |
| `max_turns` | native_recording | `--max-turns` 的原生行为（不声明 `limits.max_steps` 的依据） |
| `cancel_midtool` | native_recording（尾行时序由替身复现） | `cancel_graceful`；RC-27 |
| `background_task` | native_recording | 同一进程多次 result |
| `quota_exhausted` | synthetic_fault | `quota_exhausted`；RC-19 |
| `quota_local_time_only` | synthetic_fault | `quota_local_time_only`；RC-19 |
| `rate_limited` | synthetic_fault | `rate_limited`；RC-20 |
| `upstream_unavailable` | synthetic_fault | `upstream_unavailable`；RC-23 |
| `service_unavailable_unattributed` | synthetic_fault | 归属未知的裸 502（桥不声明 gateway 组件，RC-52 不适用，仍验证不误报网关） |
| `region_restricted` | synthetic_fault | `region_restricted`；RC-51 |
| `model_unreported` | synthetic_fault | `model_unreported`；RC-16 |
| `model_switched` | synthetic_fault | `model_switched`；RC-17 |
| `unknown_event` | synthetic_fault | `unknown_event`；RC-14 |
| `permission_prompt` | synthetic_fault | `permission_prompt`；RC-35（无头模式自动拒绝，不挂起） |
| `large_output` | synthetic_fault | `large_output`；RC-32 |
| `native_crash` | synthetic_fault | `native_crash`；RC-25 |
| `orphan_attempt` | synthetic_fault | `orphan_attempt`；RC-29 |
| `cancel_ignored` | synthetic_fault | `cancel_ignored`；RC-28 |

`gateway_unavailable` 只适用于声明了 gateway 组件的 runner；Claude 桥不声明，因此没有该场景。

## `script.json`

`{"steps": [...], "on_sigterm": {"from", "to", "exit"}, "vars": {...}}`。`steps` 按顺序执行：

| op | 参数 | 行为 |
|---|---|---|
| `replay` | `from`、`to`（不含）、`delay_ms` | 回放 `native.stdout` 的行区间 |
| `emit` | `line` | 输出一行（对象按 JSON 序列化） |
| `stderr` | `text` | 写 stderr |
| `sleep` | `ms` | 静默等待 |
| `hang` | — | 一直挂起，直到被信号结束 |
| `ignore_sigterm` | — | 之后忽略 SIGTERM |
| `spawn_orphan` | `detached`、`ms` | 拉起长时间运行的孙进程；`detached` 时以 setsid 脱离进程组 |
| `large_text` / `large_tool_result` | `chars`、`char` | 生成超大助手消息 / 工具输入与输出 |
| `kill` | `signal` | 以信号结束自身 |
| `exit` | `code` | 以退出码结束 |

`on_sigterm` 指定收到 SIGTERM 时先回放的行区间与退出码（缺省只以 143 退出）。回放时替身把 `<session-id>` 换成 argv 中的
`--session-id`/`--resume` 值、`<cwd>` 换成工作目录，并按 `vars` 替换其他占位符。

桥把 `run.start.conformance.scenario` 原样放进替身环境变量 `MAC_CONFORMANCE_SCENARIO`（JSON）：字符串是场景目录名；
对象可以带 `fixture`，并覆盖 `steps`、`on_sigterm`、`vars`。没有场景时，`--resume` 回放 `resume_turn2`，否则回放 `ok_simple`。

替身自身的前置选项（写在 `MAC_CONFORMANCE_NATIVE_CMD` 里，桥追加的 claude argv 之前）：
`--stub-launch-log <file>` 每次 `-p` 启动追加一行 `{argv, prompt, cwd, env}`（`env` 只记变量名），`spawn_orphan` 另追加 `{orphan, detached}`；`--stub-crash <code>` 启动后立即以该码退出；
`--stub-auth logged_out` 让 `auth status` 报未登录；`--stub-version <text|none>` 控制 `--version` 输出。
