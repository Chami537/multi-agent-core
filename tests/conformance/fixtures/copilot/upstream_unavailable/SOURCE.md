# upstream_unavailable — synthetic_fault

同 `quota_exhausted` 的构造，`statusCode: 503`，`errorCode: "model_overloaded"`（schema 中 `model.call_failure.errorCode` 的示例值）。copilot 直连 Copilot API，不经本机网关，所以归为 `upstream_unavailable`（RC-23）。
