# native_crash — synthetic_fault

合成故障（synthetic_fault）：按录制样本的行结构手写，只用来验证映射逻辑，不是原生证据。
ok_tools 的前 5 行（一次失败的工具调用完成）之后原生被 SIGKILL，没有 `turn.completed`/`turn.failed`。
