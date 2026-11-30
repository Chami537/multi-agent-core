# max_turns

- evidence_class: `native_recording`
- 采集日期：2026-11-30（UTC）
- derived_from: —

## 内容

`--max-turns 1`：一次模型调用（一次 Bash）之后以 `subtype: "error_max_turns"`、`terminal_reason: "max_turns"` 结束，退出码 1；注意 `num_turns` 报 2，而实际只有一个 `message.id`。用作「为何不声明 limits.max_steps」的证据与映射测试。

## 录制方法

Claude Code 2.1.310（原生二进制，linux x64）。`env -i` 清空环境后只注入 PATH/HOME/LANG/TZ/TMPDIR、独立的空 `CLAUDE_CONFIG_DIR`、推理网关地址与令牌、`DISABLE_AUTOUPDATER=1`；stdout、stderr 逐字重定向到文件，退出码另记。

命令：`claude -p --output-format stream-json --verbose --model claude-haiku-5-5 --session-id <uuid> --permission-mode bypassPermissions --permission-prompts none "<prompt>"`

本场景：附加 `--max-turns 1`，prompt 要求先后执行两次 Bash。

## 脱敏

脱敏（由录制工具在写入仓库前完成，其余字节逐字保留）：工作目录 → `<cwd>`，账号配置目录 → `<account-home>`，由工作目录拼出的项目键 → `<cwd-key>`，临时目录 → `<tmp>`，本机通信套接字 → `<socket>`，thinking 块的加密 `signature` → `<signature>`，原生会话 ID → `<session-id>`。原生替身回放时把 `<session-id>` 换回桥传入的 `--session-id`/`--resume` 值、`<cwd>` 换成进程工作目录。录制中没有密钥、令牌或个人信息；init 事件中的工具、技能、插件列表都是 Claude Code 内置项。
