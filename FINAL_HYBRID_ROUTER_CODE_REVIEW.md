# Final Hybrid Router Code Review

## Scope

This was a verification-only review of the current B1–B11 Hybrid Model Router implementation. No production code, configuration, environment values, or tests were modified.

## Evidence run

Passed:

- `node tests/hybrid-router-regression-verify.js` — B1–B10 regression suite passed.
- `node tests/hybrid-router-integration-verify.js` — real HTTP workflow route, router use, fallback, guarded tool execution, planner routing, timeline, and audit integration passed.
- `node tests/providers/provider-unit.js` — provider mocks and sanitized error handling passed.
- `node tests/security-verify.js` — permissions, protected resources, risk thresholds, and escape handling passed; symlink/junction fixture was skipped because the environment could not create it.
- `node tests/execution-reliability-verify.js` — execution reliability passed.

These are mocked or controlled integration tests. No live provider generation was performed as part of this review; live model availability remains environment-dependent.

## B1–B11 findings

### B1 — `orderCandidates()` consistency

**Status: PASS.**

`getRoutingDecision()` and `executeWithFallback()` both obtain eligible models and pass them through `orderCandidates()`. The B1 regression test verifies that the first execution attempt matches the routing decision for all covered task types.

### B2 — Retry-After parsing

**Status: PASS, with test coverage limitation.**

`parseRetryAfterMs()` accepts positive numeric seconds and future HTTP-date values, falling back to the configured cooldown for missing, invalid, zero, past, or negative values. The regression test verifies numeric seconds (`12` → approximately 12 seconds). HTTP-date parsing is implemented but is not independently asserted by the current regression suite.

**Severity: Low — test gap.**

**Recommendation:** add a deterministic unit test using a future HTTP date and a clock-controlled assertion.

### B3 — Authentication health invalidation and recovery

**Status: PASS.**

`AUTHENTICATION_FAILED` sets `authFailed: true`, clears `generationVerified`, marks the model unavailable, and does not impose a temporary cooldown. Successful generation clears `authFailed` and restores availability. Forced health refresh also clears authentication failure after a successful check. Regression coverage passed.

### B4 — `fallbackEligible`

**Status: PASS.**

Non-preferred models with `fallbackEligible: false` are excluded from fallback candidates and alternatives. The preferred model remains selectable even if it is not fallback-eligible, which preserves preferred-model semantics. Regression coverage passed.

### B5 — Decision tracking

**Status: PASS.**

Decisions are recorded for selection and execution, capped at `MAX_DECISIONS = 100`, and returned through router status. The regression suite confirms execution decisions are recorded. The bounded slice prevents unbounded in-memory growth.

### B6 — Overlapping task classification

**Status: PARTIAL.**

The matcher deliberately gives report generation, document/file formats, tool selection, summarization, classification, planning, and structured-output patterns precedence over broader patterns. However, observed results include:

```text
Classify this PDF document      -> DOCUMENT_ANALYSIS
Summarize this PDF document     -> DOCUMENT_ANALYSIS
Generate a report summarizing...-> REPORT_GENERATION
```

The first case may be expected to classify as `FILE_CLASSIFICATION`, and the second may be expected to classify as `SUMMARIZATION`, depending on task intent. The current ordering prioritizes the document-format signal over the user’s verb.

**Severity: Medium — routing accuracy edge case.**

**Affected file:** `src/models/hybridModelRouter.js`.

**Recommendation:** add explicit precedence tests for verb-plus-format combinations and distinguish extraction/classification/summarization intent before applying document-format hints. No fix was made during this review.

### B7 — `/api/router` mounting and protection

**Status: PARTIAL.**

The router is mounted at `app.use('/api/router', routerRoutes)` and is covered by the global `/api` rate limiter. The integration test confirms `/api/router/status` responds correctly.

However, `src/routes/routerRoutes.js` defines `/status`, `/models`, `/config`, `/test`, and `/health/refresh` without an explicit authentication or authorization middleware. The global middleware is rate limiting only.

**Severity: High if the server is exposed beyond a trusted local boundary; Medium for a strictly local deployment.**

**Affected files:** `server.js`, `src/routes/routerRoutes.js`.

**Recommendation:** require the project’s existing authentication/permission middleware for mutating or health-refresh endpoints, and explicitly decide whether read-only router status/config endpoints are intentionally public in the deployment model. No fix was made during this verification-only review.

### B8 — Ollama errors and token usage

**Status: PASS.**

The regression suite verifies timeout preservation and Ollama usage propagation (`promptTokens`, `completionTokens`, and `totalDuration`). Provider unit coverage also exercises normalized provider errors.

### B9 — Structured JSON and invalid JSON fallback

**Status: PASS in controlled tests.**

JSON requests include `structured_output` as a required capability. The regression test simulates invalid JSON from the first model and confirms fallback to another eligible model. The model adapter validates JSON before use; completed filesystem operations are handled by the deterministic execution layer rather than replayed by a model retry.

### B10 — Capability metadata and approved registry

**Status: PASS for structural consistency.**

The registry contains exactly five approved models. Capability/task-type consistency checks pass, including structured output, report generation, and agentic planning declarations. Cloud model IDs and Gemma’s configured model ID are consistent with the approved configuration. Cost tiers are restricted to `local` and `free` in regression coverage.

### B11 — Overall compatibility and safety

**Status: PASS for tested paths; live providers not verified.**

The workflow integration test confirms the router is used by the real HTTP workflow path and that guarded tool execution, context preservation, timeline records, and audit records remain active. Security and execution-reliability tests pass. Agent, Planner, permissions, approvals, snapshots, Keep/Undo, recovery, and audit behavior were not redesigned by the reviewed router changes.

## Capability metadata observations

- Llama 3.2 3B declares structured output and report generation, but not tool calling or complex reasoning. This is consistent with its current routing role and prevents it from being selected for tool-enabled work.
- Qwen3 4B declares structured output, tool calling, and report generation; it is eligible for lightweight tool tasks.
- Qwen3 8B declares planning, document analysis, complex reasoning, structured output, tool calling, and report generation.
- Gemma declares document analysis, complex reasoning, structured output, and report generation, but not tool calling.
- Nemotron Lightning declares complex reasoning, structured output, tool calling, and report generation.

These declarations are configuration claims and mocked-routing evidence; they are not proof of current live provider availability or quality.

## Bugs and weaknesses requiring attention

1. **High/Medium — router API protection:** no explicit auth/authorization middleware is visible on `/api/router`; rate limiting alone is not access control.
2. **Medium — overlapping classification:** document-format detection can override explicit classification or summarization verbs.
3. **Low — HTTP-date Retry-After test gap:** implementation exists, but regression coverage only asserts numeric seconds.
4. **External limitation — live providers:** this review does not establish current Ollama or OpenRouter connectivity, authentication, quota, latency, or generation success.

## Follow-up fixes applied

The three code-level review items were addressed with targeted changes:

1. `classifyTask()` now gives explicit report/tool/classification intent precedence, treats analysis-plus-summary as document analysis, and keeps plain summarization separate. Regression cases cover overlapping document, classification, and summarization wording.
2. `/api/router` now reuses `requireSupabaseUser` for production or non-loopback access. Local non-production loopback access remains available for the existing single-user frontend and test workflow. Rate limiting remains in `server.js`.
3. Regression coverage now directly tests numeric seconds, future HTTP-date, past date, missing, invalid, and very large `Retry-After` values.

Follow-up test results:

- `node tests/hybrid-router-regression-verify.js` — passed.
- `node tests/hybrid-router-integration-verify.js` — passed.
- `node tests/providers/provider-unit.js` — passed.
- Security and execution-reliability suites — passed in the prior review run.

The authentication change is verified for local loopback compatibility and uses the existing Supabase middleware for protected deployments. A live Supabase bearer-token authorization test was not run in this environment.

## Final status

The Hybrid Model Router is functionally verified for the tested routing, fallback, workflow, provider-mock, security, and reliability paths. The three identified software issues have targeted fixes and passing regression coverage. Live provider generation and live Supabase bearer-token authorization remain environment-dependent and were not claimed as verified.

### Direct answers

- Routing logic: **PASS for covered scenarios**.
- Fallback: **PASS in controlled tests**.
- Real FlowPack workflow uses the router: **PASS**.
- Safety compatibility: **PASS for executed regression paths**.
- All live providers verified: **NO / NOT VERIFIED**.
- Milestone complete: **Software-side router fixes: YES, with live-provider and live-auth limitations noted.**
