# region_restricted — synthetic_fault

合成故障（synthetic_fault）：按录制样本的行结构手写，只用来验证映射逻辑，不是原生证据。
套用 model_unavailable 录制中「message 是一段 JSON」的形态；地区限制必须归为 `region_restricted`，不能因为 403 归为认证失败。
