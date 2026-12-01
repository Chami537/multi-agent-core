# orphan_attempt — synthetic_fault

替身先拉起两个忽略 SIGTERM 的长寿孙进程（一个留在进程组内，一个 setsid 脱离），再回放 `ok_simple`（RC-29）。
