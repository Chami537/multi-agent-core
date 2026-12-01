# region_restricted — synthetic_fault

同 `quota_exhausted` 的构造，`errorType: "authorization"`（schema 列出的取值）、`statusCode: 403`，正文为地区限制文本。即使是 403 也必须归为 `region_restricted` 而不是 `auth_failed`（RC-51）。
