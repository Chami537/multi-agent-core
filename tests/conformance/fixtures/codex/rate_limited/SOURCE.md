# rate_limited — synthetic_fault

合成故障（synthetic_fault）：按录制样本的行结构手写，只用来验证映射逻辑，不是原生证据。
套用 auth_failed 录制中的 `Reconnecting... n/5 (unexpected status NNN ...)` 与 `unexpected status NNN ...` 文本形态，状态码换成 429。
