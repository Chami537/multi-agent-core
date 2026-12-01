# cancel_ignored — synthetic_fault

`ok_tools` 的前 4 行（含一次带 `usage` 的模型调用，随后工具 ACTIVE）之后挂起；原生忽略 SIGTERM，并留一个忽略 SIGTERM 的孙进程：桥必须在宽限期内 SIGKILL 整棵树（RC-28）。
