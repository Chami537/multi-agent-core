# native_crash — synthetic_fault

回放 `ok_tools` 录制直到第一次工具调用开始，stderr 写一行 panic，以退出码 2 结束，没有 `result`，不写 usage.json（RC-25）。
