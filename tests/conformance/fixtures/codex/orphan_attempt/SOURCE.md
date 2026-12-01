# orphan_attempt — synthetic_fault

合成故障（synthetic_fault）：按录制样本的行结构手写，只用来验证映射逻辑，不是原生证据。
原生留下两个忽略 SIGTERM 的孙进程（一个在进程组内，一个 setsid 脱离）后正常结束；桥退出前必须清掉它们。
