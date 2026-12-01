# upstream_unavailable — synthetic_fault

合成故障（synthetic_fault）：按录制样本的行结构手写，只用来验证映射逻辑，不是原生证据。
同 rate_limited，状态码为 503。桥不经网关（`--ignore-user-config` 不加载自定义 provider），5xx 归为 `upstream_unavailable`。
