# A1 model policy implementation

This implements Supervisor Protocol 0.3, §19 and SD-24–SD-29. The frozen
[protocol](supervisor-protocol.md#19-模型选择策略约束amendment-a1-草案) is the contract.
Runner Protocol is unchanged. Native Codex, Antigravity and Copilot adapter work
is outside this change; integration evidence here uses the real shim and fake endpoint.

## Instance configuration

The embedding application must pass `ServerConfig.modelPolicy` to
`createApiServer`. There is no production policy default, inferred class or
model-tier table. Read the active table from `GET /v0/capabilities.model_policy`.
Choose deployment bounds explicitly; the values in `tests/helpers/model-policy.ts`
are test fixtures only.

`ModelPolicyInput` has `id`, positive integer `version`, UTC `activated_at`, and
exactly one `ClassRule` for each vocabulary class, in any input order. Each rule
has `tier.{floor,ceiling}`, `effort.{floor,ceiling}`, `uncontrolled_effort`,
`on_effective_breach` and `runners`. The runner map can replace whole rule fields
for registered runners. Both bounds must be valid, ordered vocabulary values;
`default` is excluded from the effort ladder. Unknown fields and invalid enum
types reject startup. `framework` is reserved and cannot be a token principal.

The server detaches and validates this input, orders classes by the vocabulary,
and computes `sha256` over JCS `{classes}`. An optional supplied hash must match.
The active snapshot is persisted. Restarting with a different table at the same
version, an older version or a skipped version rejects startup.

An application reloads with `api.reloadModelPolicy(nextInput)`, supplying the next
version (current + 1). Success persists the table and emits `capabilities.changed`
with `changed.fields: ["model_policy"]`; the capabilities ETag changes. Invalid
reload returns `false`, retains the old table and emits `model_policy_rejected`.
Queued runs retain their admitted snapshot and can start under it. A new
selection operation uses the currently active table.

## Admission and records

The same gate covers task creation, append, dry-run validation, PATCH,
continue, automatic continuation and each batch-adjust item. Schema errors take
precedence over A1 rules: writes return 400; 0.3 validate returns 200/`ok:false`
with null policy previews. Otherwise policy refusal is 422, with all applicable
rules and their required placement, dimension, value, tiers, bound and policy
fields. Dry-run does not persist decisions or reserve their results.

Primary and fallback placements require explicit models and efforts. Candidate
accounts contribute their own catalog tiers and effort-control facts. If every
candidate fails capability validation, capability errors are returned without
spurious policy or redundant-override errors. Fallbacks also undergo frozen
review constraints; dispatch checks the actual subject runner and terminal SHA.

`run.model_policy` contains `requested`, `policy_decision` and `effective`.
Decision IDs, previous IDs, snapshot hashes, placement rules and actors are
recorded in the resource mutation transaction. Service-owned `kind:model_policy`
journals have stages `decision`, `effective`, or `auto_continue_blocked`.
Clients cannot create this reserved journal kind. Frozen capability/tier
warnings use separate `kind:decision` validation-warning entries; A1
`policy_decision.warnings` contains only class warnings.

Overrides list individual bounds and need a nonblank reason (at most 500
characters). Explicit non-null overrides require `decide`. Omitting an override
can carry only the previous decision's currently live bounds, within the
original actor's approved class, placement and extent. Shrinkage removes bounds
permanently; the historical requested object cannot restore them. Explicit null
removes an override without requiring `decide`, and remaining breaches still
reject. Reason, scope, redundant bounds and underlying breaches are independent.

Batch-adjust captures its target set once, with durable progress and a policy
decision/journal transaction per item. A rejected item does not prevent other
items from being adjusted. Recovery resumes this fixed plan without adjusting a
completed item twice or admitting a later matching run.

Automatic continuation retains class and eligible override authorization, and
records `decided_by: framework`. A new policy refusal leaves the interrupted
source untouched, creates no successor, and records one alert and one blocked
attempt journal. Later policy relaxation does not silently retry that attempt.
`region_restricted` is not eligible for automatic continuation.

## Effective evidence and client obligations (C-12)

Within the ingest transaction, budget evaluation precedes effective-value
reconciliation and any guard stop request; outcome candidate registration comes
last. A breach first reported in a completed final receipt can therefore pause
the run before deliverable validation. Budget stops retain precedence. Paused
work retains WIP and opens the paused-run approval. The candidate outcome is
retained in an anomaly journal.

The effective record distinguishes `consistent`, `divergent`, `out_of_policy`,
`unverified`, `pending` and `not_applicable`. It records current segment values
separately from the earliest worst result and strongest action. Unknown evidence
remains null. Catalog aliases are recognized; uniquely mapped native effort
evidence is normalized. Uncatalogued models and unmapped native effort breach
policy. Unreported dimensions become unverified at drained segment exit;
unverified alerts depend on the declared reporting capability. A no-work retry
segment is excluded only when it never reported either dimension.

C-12 applies to clients and human supervisors:

- Supply each run's `task_class` from task difficulty; level and role do not
  determine it. Public `RunSpec` requires the field.
- Send an explicit ladder effort for controlled models. `default` cannot inherit
  local settings, even with an override. Uncontrolled models require the policy's
  allowance or a specific `uncontrolled_effort` override.
- Use overrides for justified individual exceptions. Explain why an in-range
  choice is insufficient or why a lower choice is necessary. Expand approval
  explicitly when class, placement or the approved extent changes.
- Treat `pending` and `unverified` as unresolved evidence. Handle or journal
  `model_policy_breach` alerts and paused runs before continuing.
- Send protocol 0.3 for A1 fields. Writes require an exact supported version;
  do not retry a rejected write using a lower version. A 0.2 request cannot carry
  A1 fields and receives the same policy gate for inherited resource values.

The repository exposes a server API and request types, rather than a supervisor
client SDK. The C-12 difficulty judgment and explanation quality remain client
responsibilities; tests verify the server cannot infer or bypass them.

## Verification map

All references below are executable tests. Labels refer to the complete revised
§19.10 table, including its rework expansions, rather than the earlier draft.

| Alias | File |
| --- | --- |
| config | `tests/model-policy.test.ts` |
| admission | `tests/model-policy-admission.test.ts` |
| effective | `tests/model-policy-effective.test.ts` |
| HTTP | `tests/api/model-policy.test.ts` |
| supplemental | `tests/api/model-policy-conformance.test.ts` |
| runtime | `tests/api/model-policy-runtime.test.ts` |
| audit | `tests/api/model-policy-audit.test.ts` |
| compatibility | `tests/api/model-policy-compatibility.test.ts` |

| Clause/subcases | Evidence and negative controls |
| --- | --- |
| S-43(a), (d) | HTTP missing/null class, 0.2 unknown fields; supplemental append/validate on both versions |
| S-43(b) | HTTP global schema precedence and structural overrides; audit malformed fallbacks, PATCH/continue 400 and nested unknown-field refusal |
| S-43(c) | HTTP default inheritance and unsupported default; supplemental mixed-account controlled/uncontrolled facts |
| S-43(e) | Supplemental legacy continue; runtime unclassified automatic continuation blocked once |
| S-43(f) | HTTP null creation/PATCH/continue with unchanged source; supplemental legacy classification |
| S-43(g) | HTTP 0.2 carry/PATCH/continue and unknown override; supplemental direct/inherited field paths and legacy reselection |
| S-43(h) | HTTP mixed classified/legacy batch on 0.2 |
| S-44(a), (b), (c), (g) | Admission independent range errors/fields; supplemental every class boundary; HTTP atomic refused PATCH |
| S-44(d) | HTTP fallback-only failure, explicit placement paths and absent fallback fields |
| S-44(e) | Config runner deltas and supplemental identical-selection runner comparison |
| S-44(f), (h), (i) | Supplemental concrete-model multi-account tiers, both bounds, unavailable candidates; admission sorted/deduplicated tiers |
| S-45(a) | Supplemental every class ceiling for both dimensions; admission and HTTP bound metadata |
| S-45(b) | Supplemental mixed-account denial, explicit uncontrolled override/allow; effective not-applicable unit and runtime checks |
| S-45(c) | HTTP refused continue above effort ceiling, unchanged source |
| S-45(d) | HTTP per-item batch effort breach with successful peer |
| S-46(a), (b) | Admission four missing/empty reasons; HTTP reason collection, overlength schema and malformed bounds |
| S-46(c), (d), (f) | Admission/HTTP independent redundant, scope, reason and original-breach reporting |
| S-46(e) | HTTP immutable refused replay and changed-body conflict |
| S-46(g), (h) | Supplemental explicit PATCH/continue scope; HTTP identical explicit override still requires decide |
| S-47(a), (b) | Supplemental five individual bounds/decision fields/exact journal; HTTP snapshot hash and mutation/journal rollback |
| S-47(c), (d) | HTTP 0.2 carry without decide, actor attribution, full/partial shrink, removed bound cannot revive |
| S-47(e), (f) | HTTP continue origin and create replay retaining decision and journal counts |
| S-47(g) | HTTP fallback-only override; real runtime dispatch to approved fallback and its admitted range |
| S-47(h) | HTTP replacement/removal, supplemental continue replacement/removal and explicit scope |
| S-47(i) | Admission class/placement/extent refusal; supplemental return to origin effort extent and submit-only class-change refusal; HTTP new fallback refusal |
| S-47(j) | HTTP append override alongside ordinary admission |
| S-47(k) | HTTP batch carry, shrink, refused further breach, dry-run and durable fault recovery |
| S-47(l) | Supplemental two account tiers, two independent override bounds and sorted tiers |
| S-47(m) | Runtime framework automatic successor with original override actor and decision linkage |
| S-48(a), (b), (c) | Real runtime divergence/aliases/uncatalogued models, model_switch, pause/alert, WIP/approval and breach details |
| S-48(d), (e) | Real runtime effort breaches/native mapping/unreported/none; effective pending-to-unverified and null evidence; audit drained forced-stop exit |
| S-48(f), (g) | Real two-segment recovery retains worst; override expands only admitted range; effective earliest-tie control |
| S-48(h) | Real final-only breach and WIP; budget-first ingest control; effective-journal fault rolls back guard, reports, candidate, alerts and cursor; candidate outcome journal |
| S-48(i) | Real no-report T8 then success; audit reporting T8 preserves earlier breach/action |
| S-49(a), (b) | Config invalid table matrix and order-independent hash; audit enum-array bypass controls; HTTP startup/reserved actor/reload/rejection/ETag; supplemental failed startup activation |
| S-49(c), (d) | HTTP old snapshot/new PATCH policy and immutable refused/client_ref replay; runtime old admitted queue still starts |
| S-49(e) | HTTP both warning directions/stable IDs/rehome; supplemental parallel tier/class warnings and frozen-warning journal |
| S-49(f) | Real tightened-policy automatic refusal, once-only attempt, no later relaxation retry |
| S-49(g) | HTTP client-owned model_policy journal refusal |
| S-49(h) | HTTP null/current class groups and counts; supplemental actual rework submission with different successor class |
| C-12 | Supplemental cross product of task_class/level, default rejection and scoped overrides; compatibility write-minor refusal; public type negative controls |

Independent review regressions additionally cover original R1–R7 and N1–N4:
reporting T8 history, enum coercion, drained stops, malformed fallback schema,
nonretryable automatic continuation, every-placement independence, implicit
review cycles, deferred pinned SHA and frozen tier warnings. Passing positive
tests alone is not evidence for these invariants.

Run the repository checks with bounded commands:

```sh
timeout 300 npm test
timeout 60 npm run typecheck
```

`typecheck` includes the public request/type fixture and its negative controls.

The inherited skipped native-runner cases remain outside fake-backed evidence.
This change does not claim Phase 4 completeness for all S-01–S-49, native adapter
admission, or client operational compliance merely from server test counts.
