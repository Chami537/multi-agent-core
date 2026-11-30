# resume_turn2

- evidence_class: `native_recording`
- 采集日期：2026-11-30（UTC）
- derived_from: —

## 内容

`--resume <ok_simple 的会话 ID>` 的第二轮。证明：续接沿用同一会话 ID；`result.usage` 与 `model_usage_since_last_result` 只覆盖本进程；`total_cost_usd` 与 `modelUsage` 是恢复后的整个原生会话累计值（0.00487601 = 0.0034774 + 0.00139861）。

## 录制方法

Claude Code 2.1.310（原生二进制，linux x64）。`env -i` 清空环境后只注入 PATH/HOME/LANG/TZ/TMPDIR、独立的空 `CLAUDE_CONFIG_DIR`、推理网关地址与令牌、`DISABLE_AUTOUPDATER=1`；stdout、stderr 逐字重定向到文件，退出码另记。

命令：`claude -p --output-format stream-json --verbose --model claude-haiku-5-5 --session-id <uuid> --permission-mode bypassPermissions --permission-prompts none "<prompt>"`

本场景：以 `--resume` 代替 `--session-id`，prompt 为 "Now reply with exactly the word: pong2"。

## 脱敏

脱敏（由录制工具在写入仓库前完成，其余字节逐字保留）：工作目录 → `<cwd>`，账号配置目录 → `<account-home>`，由工作目录拼出的项目键 → `<cwd-key>`，临时目录 → `<tmp>`，本机通信套接字 → `<socket>`，thinking 块的加密 `signature` → `<signature>`，原生会话 ID → `<session-id>`。原生替身回放时把 `<session-id>` 换回桥传入的 `--session-id`/`--resume` 值、`<cwd>` 换成进程工作目录。录制中没有密钥、令牌或个人信息；init 事件中的工具、技能、插件列表都是 Claude Code 内置项。
