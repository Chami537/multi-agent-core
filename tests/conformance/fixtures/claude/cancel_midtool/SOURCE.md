# cancel_midtool

- evidence_class: `native_recording`
- 采集日期：2026-11-30（UTC）
- derived_from: —

## 内容

前台 Bash 工具运行中收到 SIGTERM：原生进程 0.67 秒内退出（退出码 143），先写出被杀工具的 `tool_result`（"Exit code 137"），没有 result 行。同时观察到 Bash 工具进程用 setsid 脱离了 claude 的进程组与会话（bash: pgid=sid=自身；命令再单独成组）。

## 录制方法

Claude Code 2.1.310（原生二进制，linux x64）。`env -i` 清空环境后只注入 PATH/HOME/LANG/TZ/TMPDIR、独立的空 `CLAUDE_CONFIG_DIR`、推理网关地址与令牌、`DISABLE_AUTOUPDATER=1`；stdout、stderr 逐字重定向到文件，退出码另记。

命令：`claude -p --output-format stream-json --verbose --model claude-haiku-5-5 --session-id <uuid> --permission-mode bypassPermissions --permission-prompts none "<prompt>"`

本场景：由 Python 工具以新会话启动 claude，等 /proc 中出现工具子进程后对 claude 发 SIGTERM。`script.json` 把录制切成两段：前两行立即回放，第三行只在收到 SIGTERM 时回放，然后以 143 退出——行内容是原生录制，「收到信号才输出尾行」的时序由替身复现。

## 脱敏

脱敏（由录制工具在写入仓库前完成，其余字节逐字保留）：工作目录 → `<cwd>`，账号配置目录 → `<account-home>`，由工作目录拼出的项目键 → `<cwd-key>`，临时目录 → `<tmp>`，本机通信套接字 → `<socket>`，thinking 块的加密 `signature` → `<signature>`，原生会话 ID → `<session-id>`。原生替身回放时把 `<session-id>` 换回桥传入的 `--session-id`/`--resume` 值、`<cwd>` 换成进程工作目录。录制中没有密钥、令牌或个人信息；init 事件中的工具、技能、插件列表都是 Claude Code 内置项。
