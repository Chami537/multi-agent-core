# cancel_ignored — synthetic_fault

替身忽略 SIGTERM，并拉起一个同样忽略 SIGTERM 的孙进程，回放 `ok_tools` 录制到第一次工具调用开始，然后一直挂起（RC-28）。
