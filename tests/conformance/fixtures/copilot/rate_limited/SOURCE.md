# rate_limited — synthetic_fault

同 `quota_exhausted` 的构造，`errorType: "rate_limit"`、`statusCode: 429`、`eligibleForAutoSwitch: false`；正文取自 `copilot help limits` 列出的限速提示 `You've hit the rate limit for this model.`，另加相对时长 `Please try again in 5 minutes.`：`retry_after_s` 应为 300（RC-20）。
