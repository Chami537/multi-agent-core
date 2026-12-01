# orphan_attempt — synthetic_fault

合成故障（synthetic_fault）：按录制样本的行结构手写，只用来验证映射逻辑，不是原生证据。
原生留下两个忽略 SIGTERM 的孙进程（一个在进程组内，一个 setsid 脱离）后正常结束；桥退出前必须清掉它们。
原生在 turn 开始后留下孙进程并停留 600 ms 再结束：桥按 200 ms 轮询记录进程树，在两次轮询之间完成「拉起并脱离」的孙进程可能漏记（已知限制，见 docs/codex-bridge.md）。
