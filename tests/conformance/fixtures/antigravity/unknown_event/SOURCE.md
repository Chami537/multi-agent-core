# unknown_event — synthetic_fault

`ok_simple` 中插入一个未知顶层事件、一个未知步骤类型（ACTIVE 与 DONE）和一行非 JSON 输出；每个都要成为 `native.unknown`（同一步骤只报一次），run 照常完成（RC-14）。
