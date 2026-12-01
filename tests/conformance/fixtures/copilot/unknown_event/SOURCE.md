# unknown_event — synthetic_fault

在 `ok_simple` 录制的 `user.message` 之后插入一行 schema 中没有的事件类型 `session.hologram` 与一行非 JSON 文本，其余逐字为 `ok_simple`（usage.json 同 ok_simple）。期望：各一条 `native.unknown`，run 正常完成（RC-14）。
