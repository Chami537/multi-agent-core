# unknown_event — synthetic_fault

合成故障（synthetic_fault）：按录制样本的行结构手写，只用来验证映射逻辑，不是原生证据。
在 ok_simple 中插入未知顶层类型、非 JSON 行和未知 item 类型；三者都必须成为 `native.unknown`，run 照常完成。
