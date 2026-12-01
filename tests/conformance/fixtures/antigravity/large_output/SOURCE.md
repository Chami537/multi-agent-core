# large_output — synthetic_fault

一个 300 000 字符的 `agent_response` 与一次命令行 10 万字符、输出 2 万字符的 `run_command`，再接 `ok_simple`：消息、工具输入与输出都要截断，每条协议行小于 1 MiB（RC-32）。
