# orphan_attempt — synthetic_fault

替身先拉起两个忽略 SIGTERM 的孙进程（一个留在进程组内，一个 setsid 脱离），静默 600 毫秒（让桥的 200 毫秒进程树轮询记下它们），再回放 `ok_simple` 其余部分并正常退出：桥退出时两者都必须已结束（RC-29）。
