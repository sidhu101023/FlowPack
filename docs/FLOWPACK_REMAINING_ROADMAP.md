# FlowPack Remaining Development Roadmap

**Audit date:** 2026-12-29  
**Scope:** Source/config/test/documentation inspection, plus encoding scan and mocked provider unit test. No live provider calls or persistent-state-mutating full suites were run.

## Executive project status

FlowPack is a sizeable local-first file workflow MVP with package import/install, context-aware file scanning, a direct-provider agent, guarded filesystem tools, approvals, snapshots, audit events, review/undo controls, and an additional hybrid-router-backed agentic engine. The five claimed milestones are not all complete as a user-facing integrated product. In particular, the hybrid engine is not routed from `server.js`, so the primary UI agent does not receive hybrid-model task routing or model fallback.

**Overall:** core local workflow MVP is implemented; integration, model availability, generality and release evidence remain incomplete. **Production readiness: not established.** Existing `docs/PRODUCTION_READINESS.md` itself requires regression, provider, deployment and browser gates.

## Evidence and status vocabulary

Feature statuses in this report use the requested categories: **Complete and verified**, **Implemented but not fully verified**, **Partially implemented**, **Configured but not connected**, **Mocked or simulated**, and **Not implemented**. “Verified” refers only to evidence stated here. Existing documents can establish historical test claims but do not establish a fresh pass during this audit. No secrets are reproduced.

The only tests executed for this audit:

- `node scripts/check-text-encoding.js` — passed for 102 source/documentation files.
- `node tests/providers/provider-unit.js` — passed using mocked HTTP only.

## Five previous milestones

| Milestone | Original objective | Implemented features and evidence | Tests and verification | Missing functionality / limits | Final status |
|---|---|---|---|---|---|
| 1. Hybrid Model Router | Classify tasks, route across local/cloud models, check availability, fallback. | `src/models/hybridModelRouter.js`, `modelRegistry.js`, `modelManager.js`, `providers/ollamaProvider.js`, `providers/openRouterProvider.js`, `config/models.json`, `src/agentic/modelAdapter.js`. | Provider mocked unit suite passed in this audit. Router-backed adapter/engine have tests by source; no current live provider test. | Not wired into `server.js` or the UI execution route; Gemini excluded; model availability currently unverified; router telemetry issues noted in hybrid report. | **PARTIALLY COMPLETE** |
| 2. Agentic Intelligence | Natural-language understanding, context inspection, dynamic planning, tool selection, observation and replan. | `src/agentic/*` implements stages and `runAgenticTask`; registered tools in `src/toolRegistry.js`. `tests/agentic-verify.js` includes mock model planning and scenario tests. | Historical `FEATURE_STATUS.md` reports 20 scenarios passed; not run in this audit. | Engine not connected to API/UI; deterministic fallback and mocked model paths do not establish live model-backed execution. Generality remains bounded by filesystem tools, schemas and safeguards. | **IMPLEMENTED BUT NOT FULLY VERIFIED** |
| 3. Complete Workflow Execution | Execute multi-step workflows with durable state and result verification. | Connected `src/agent.js` function-call loop; context/organization plan APIs; `src/agentTools.js`; `src/execution/collegePlanExecutor.js`; execution lifecycle and Keep/Undo routes. | Historical test claims in `FEATURE_STATUS.md`; not freshly run. Source includes dedicated reliability tests. | Multiple paths coexist; legacy runner and static workflow descriptions may share behavior; not every package’s distinct semantics or crash/race behavior is proven. | **IMPLEMENTED BUT NOT FULLY VERIFIED** |
| 4. Safety and Recovery | Permissions, approvals, safe paths, snapshots, undo and recovery. | `sandboxGuard.js`, `riskPolicy.js`, `toolRegistry.js`, `agentTools.js`, `pathLocks.js`, `executionRecovery.js`, durable audit in `storage.js`. | Historical security/reliability claims; current encoding/provider tests do not cover these. Existing docs mark symlink/junction and hostile process races as limited/skipped. | Local single-user boundary; external-process races and interrupted move/copy inference remain incomplete; hosted two-user RLS not verified. | **IMPLEMENTED BUT NOT FULLY VERIFIED** |
| 5. Final MVP | Usable UI, documented workflow, validation and release readiness. | Static UI/gallery/monitor, import/install, context/plan approval, execution review, bilingual history, docs and workflow fixtures. | Two safe checks passed this audit; historical docs report broader suite/live Gemini/browser checks. | Full regression, current live models, browser smoke and cloud deployment gates were not repeated. UI uses a different agent path from hybrid engine. | **PARTIALLY COMPLETE** |

## Audit of the eight planned phases

### Phase 1 — Real Gemini API integration (Critical)

**Status:** **Implemented but not fully verified.** The real SDK client is present (`src/geminiClient.js`) and direct calls exist in the active agent/planner path (`src/agent.js`, `src/planner.js`). Timeout/retries and JSON/function-call handling are implemented. Environment variables are configured by name in `.env.example`; secrets are not part of the report. Gemini is not connected to `hybridModelRouter` or shared provider health/fallback. A live integration script exists (`tests/integration-gemini.js`) but was not run in this audit. Rate-limit handling is error messaging plus retry of 429; no durable quotas or broad retry policy is evidenced. Current authentication/inference is unverified.

### Phase 2 — General-purpose agentic workflow engine (Critical)

**Status:** **Partially implemented.** `src/agentic/engine.js` has request understanding, environment inspection, state analysis, dynamic plan, plan validation, tool selection, permission/approval, execution, observation, failure handling, replan and final verification. Tests use mocked models. However, `server.js` never imports this engine. Current user-facing `/api/workflows/:id/agent-run` routes into `src/agent.js` and selected direct Gemini/Ollama client. The engine’s own tool set is still a constrained filesystem registry; arbitrary app/tool discovery is not present. It is a substantial prototype, not an integrated general-purpose agent.

### Phase 3 — Intelligent context detection and adaptation (Critical)

**Status:** **Implemented but not fully verified.** `src/context/workspaceScanner.js`, `fileClassifier.js`, `documentAnalyzer.js`, `folderMapper.js`, `contextManager.js`, and `planValidator.js` scan bounded authorized roots, classify supported file types, analyze bounded documents, fingerprint state, detect duplicates/conflicts, validate mappings and refresh changed paths. The engine’s environment inspector uses this context. Context retention is per task snapshot, not a general cross-task semantic memory. Limits and unsupported formats constrain completeness; incomplete scans should block/qualify planning. Tests exist (`tests/context-verify.js`, agentic tests) but were not rerun.

### Phase 4 — Permissions and safety (Critical)

**Status:** **Implemented but not fully verified.** Path grants, canonical path/symlink-aware checks, protected resources, action scopes, risk policy, approvals, snapshots, undo, path locks and hash-chained audit events exist across `src/sandboxGuard.js`, `riskPolicy.js`, `protectedResourceConfig.js`, `agentTools.js`, `storage.js`, `executionRecovery.js`, and `pathLocks.js`. Strongest guarantee is for the local single-user app. The cloud persistence layer has auth/owner checks but live two-user RLS is unverified. External-process races and automatic inference after an orphaned intent are not complete. Historical docs identify unavailable Windows symlink fixtures as skipped.

### Phase 5 — Real application integrations (High)

**Status:** **Not implemented** for external productivity applications. Local filesystem tools are a real integration and Supabase offers persistence APIs, but the repository has no verified Drive, Gmail, Sheets, Docs, OneDrive, Excel, Word or Notion connector. `docs/INTEGRATIONS.md` explicitly says none is connected. Placeholder environment variables do not change this conclusion. No OAuth flows, external read/write operations or file sync implementation were found.

### Phase 6 — Portable workflow packaging (Critical)

**Status:** **Partially implemented.** Workflow JSON definitions, import validation and installation exist (`workflows/*.flow.json`; `server.js` 203-383). A workflow can be imported and its path grants reviewed. This is not a proven export/import portability guarantee: no dedicated export route/command, full dependency/model/tool manifest, compatibility validator, fresh-machine rebinding test, or guaranteed workflow-specific execution portability was found. AWF is explicitly rejected in README.

### Phase 7 — Workflow chaining and sharing gallery (Bonus)

**Status:** **Partially implemented** for local catalog/gallery and single workflow execution; **not implemented** for chaining and sharing. Library/My Workflows and package import exist. No output-to-input workflow contract, dependency scheduler, conditional chain runner, remote gallery service, publisher/version trust model or shared package validation lifecycle beyond local import validation was found.

### Phase 8 — Audit, performance and final validation (Critical)

**Status:** **Partially implemented.** Execution timeline, audit ledger, model decision fields, per-action durations and reliability tests exist. Router/model health is in-memory; there is no evidenced metrics backend, latency/failure dashboard, resource monitoring or production alerting. Historical docs report test suites and live Gemini activity, while `docs/PRODUCTION_READINESS.md` records baseline failures and blocked Ollama/OpenRouter connectivity at the time of that report. Fresh full regression/live provider/browser/security validation was not run for this audit. Production readiness is not established.

## Consolidated development gap analysis

| Phase | Feature | Current status | Existing implementation | Missing work | Priority |
|---|---|---|---|---|---|
| 1 | Gemini SDK inference, function calls, JSON responses | Implemented but not fully verified | `src/geminiClient.js`; active `src/agent.js`; tests `tests/integration-gemini.js` | Current controlled live auth/inference check and error/rate-limit evidence | Critical |
| 1 | Gemini in hybrid routing and fallback | Configured but not connected | Gemini direct client exists; router only uses Ollama/OpenRouter | Unified provider contract, route health and fallback integration | Critical |
| 1 | Gemini automated current verification | Implemented but not fully verified | Live integration test file | Run with authorized environment; record safe date/model/result | Critical |
| 2 | Dynamic NL planning, tool selection, dependencies, observation/replanning | Implemented but not fully verified | `src/agentic/*`; mocked scenarios | Current verification and real-provider E2E; connect to API | Critical |
| 2 | Hybrid agentic engine user-facing integration | Configured but not connected | `runAgenticTask` exists; `server.js` calls `src/agent.js` instead | Route/adapter integration; resolve state and safety parity | Critical |
| 2 | Arbitrary application/tool discovery | Not implemented | Fixed `TOOL_DECLARATIONS` and `ToolRegistry` | Connector discovery/registration and capability contracts | High |
| 3 | Bounded file/folder/document context, fingerprints, duplicates | Implemented but not fully verified | `src/context/*` and tests | Fresh context regression and large/incomplete scan coverage | Critical |
| 3 | Cross-task context and context switching | Partially implemented | Per-execution task/context snapshot | Explicit workspace/task isolation and retention lifecycle | Medium |
| 4 | Local filesystem grant/risk/approval/snapshot/audit | Implemented but not fully verified | `sandboxGuard`, `riskPolicy`, `agentTools`, `storage`, `pathLocks` | Fresh full suite, race/interruption tests, OS coverage | Critical |
| 4 | Multi-user cloud execution and RLS | Mocked or simulated | Supabase auth/repositories/migration; persistence tests use FakeClient | Hosted two-user RLS and isolation verification; deployment hardening | Critical before cloud release |
| 5 | External productivity connectors | Not implemented | `docs/INTEGRATIONS.md` only | Select connector, OAuth, read/write, scopes, audit, tests | High |
| 6 | Versioned import and permission review | Implemented but not fully verified | `.flow.json`, workflow import/install routes | Fresh install validation; package compatibility cases | Critical |
| 6 | Export and fresh-machine portability | Not implemented | Workflow JSON files only | Export artifact, dependency/model/tool manifest, rebinding and validation | Critical |
| 7 | Workflow catalog/gallery and local sharing by file import | Partially implemented | UI catalog, import routes | Trusted discovery/distribution and version governance | Bonus |
| 7 | Chaining, conditions, output/input passing | Not implemented | No chain scheduler/contracts found | Contract schema, execution graph, resume/recovery semantics | Bonus |
| 8 | Audit events and action metrics | Implemented but not fully verified | `src/storage.js`, task timelines, model decisions | Current full regression and durability/volume evidence | Critical |
| 8 | Persistent model routing metrics and monitoring | Partially implemented | In-memory router state and decision fields | Actual attempt telemetry, persistent metrics, dashboard/alerts | High |
| 8 | Production acceptance suite | Implemented but not fully verified | `package.json` test scripts, provider and integration scripts | Run full clean-state suite, live model/browser/security/deployment gates | Critical |

### Duplicate or alternate implementations to account for

- There are three planning styles: fixed/deterministic legacy `src/planner.js`, Gemini-driven workflow planning in `src/planning/collegeSubmissionPlanner.js`, and general structured planning in `src/agentic/dynamicPlanner.js`. Do not build a fourth planner before choosing how these relate.
- There are two agent paths: `src/agent.js` is connected to the UI; `src/agentic/engine.js` is router-backed but not connected. Integrate or retire one before duplicating safety, status, and persistence behavior.
- “Portable workflows” already partly exists as versioned JSON packages and import/install grants. Remaining phase 6 work is actual export, dependency/compatibility and fresh-install portability, not a second package format by default.
- “Audit/rollback” already exists in local storage/snapshots and does not need a duplicate logging subsystem. Gaps are evidence quality, telemetry, full recovery semantics and production validation.

## Dependencies and parallel work

```mermaid
flowchart LR
  A[Choose and integrate one agent execution path] --> B[Hybrid/Gemini provider contract + current live verification]
  B --> C[Integrated agentic E2E acceptance]
  C --> D[Portable workflow dependency manifest]
  E[Safety race/recovery verification] --> C
  F[Context limits and regression] --> C
  C --> G[External connector architecture]
  G --> H[Connector-specific auth/read/write/audit]
  D --> I[Workflow chaining and sharing]
  C --> J[Performance/observability]
  H --> K[Production release gates]
  I --> K
  J --> K
```

**Sequential dependencies:** First decide and connect the supported agent path. Then standardize routing/provider behavior and prove current inference. Integrated E2E should precede workflow portability guarantees and new external tools. Workflow chaining depends on portable workflow contracts. A connector should not be built before its tool permissions, approval, audit and credential lifecycle are mapped.

**Can run in parallel:** provider live test harness cleanup and source-level engine integration design; local safety race matrix and context scan regression; workflow export schema design and observability design. These can proceed while preserving existing APIs, but should converge on the chosen execution-state model.

## Recommended development sequence

This ordering follows dependencies rather than the phase numbers.

### 1. Integrate one supported agent path and close the hybrid routing gap

- **Objective:** make the intended router-backed agent the route the UI actually executes, or explicitly narrow the hybrid milestone and label the modes.
- **Existing files:** `server.js`, `src/agent.js`, `src/agentic/engine.js`, `src/agentic/modelAdapter.js`, `src/models/hybridModelRouter.js`.
- **Likely changes/new files:** route adapter/state transition mapping; provider-contract tests; no duplicate planner unless integration proves needed.
- **Dependencies/challenges:** preserve installed grant semantics, approvals, context confirmation, Keep/Undo, persistence, cancellation and recovery while switching execution semantics.
- **Testing strategy:** route-level mocked E2E; user state transitions; denied approval, provider failure, retry and undo; real read-only inference only after mock suite passes.
- **Acceptance/completion:** UI launch reaches the chosen engine; model decision and actual attempted provider are visible/persisted; every action still passes existing permission and recovery checks; no endpoint silently falls back to an unverified provider.

### 2. Verify providers and unify Gemini only if shared routing is intended

- **Objective:** prove current Ollama/OpenRouter/Gemini connectivity without using configuration as evidence.
- **Existing files:** `src/geminiClient.js`, `src/providers/*`, `src/models/*`, `tests/providers/*`, `tests/integration-gemini.js`.
- **Testing:** separately report configured, reachable, generation-verified, latency and sanitized failure category for each configured model. Keep live tests opt-in and safe.
- **Acceptance:** each model has reproducible connection/inference evidence; retries/cooldowns are tested; current actual attempts are recorded accurately; secret values never appear.
- **Definition:** the router’s supported providers have an explicit production policy and current test report; Gemini is either integrated or clearly remains a distinct mode.

### 3. Complete integrated agentic/context/safety acceptance

- **Objective:** verify dynamic planning and context against real tasks while retaining backend enforcement.
- **Existing files:** `src/agentic/*`, `src/context/*`, `src/sandboxGuard.js`, `src/agentTools.js`, `src/executionRecovery.js`, tests `agentic-verify.js`, `context-verify.js`, `execution-reliability-verify.js`, `security-verify.js`.
- **Testing:** full suite with known fixture backup/restore procedure; model mocks plus controlled live read-only and reversible mutation scenarios; interruption/race matrix; supported OS coverage.
- **Acceptance:** routes, user-visible states, actual results, verification, snapshots and recovery agree; skipped tests are clearly separated from passed tests; no unresolved baseline regression.
- **Definition:** one end-to-end execution has traceable request, provider, plan, permission decisions, action results, verification and safe Keep/Undo.

### 4. Finish workflow portability

- **Objective:** make JSON workflow packages portable across fresh installs.
- **Existing files:** `workflows/*.flow.json`, `server.js` import/install APIs, `src/seed.js`, schemas under `schemas/`.
- **Likely new work:** exporter, dependency/model/tool capability manifest, schema/version compatibility validator and path-variable rebinding.
- **Testing:** export then import into clean isolated data state; reject missing tools/model requirements; ensure path grants require fresh review.
- **Acceptance:** a workflow moved to a clean FlowPack installation validates, discloses dependencies, binds new user paths, and runs without hidden demo fixtures.

### 5. Add observability and final validation

- **Objective:** establish operational readiness evidence.
- **Existing files:** `src/storage.js`, router/model manager, task timelines, `docs/PRODUCTION_READINESS.md`.
- **Likely work:** accurate per-attempt events, persistent aggregate metrics, latency/failure/timeout views and deployment checklists.
- **Testing:** complete regression, provider matrix, browser smoke, recovery and security suite, load/resource limits, deployment smoke.
- **Acceptance:** reproducible results and release gates for the target environment; all failed/skipped checks explained; no unsupported claims.

### 6. Implement one real application connector

- **Objective:** expand beyond local files after the central tool execution policy is stable.
- **Existing files:** `src/toolRegistry.js`, `src/agentTools.js`, `src/riskPolicy.js`, `src/protectedResourceConfig.js`, `src/persistence/authMiddleware.js`; integration design in `docs/INTEGRATIONS.md`.
- **Likely work:** choose one connector, backend OAuth lifecycle, credential storage, scoped read/write tools, approval and audit integration.
- **Testing:** mocked auth/API plus controlled live account and cross-account/scopes tests.
- **Acceptance:** authenticated read/write integration is user-visible, scoped, audited and recoverable where possible; revoked credentials fail closed.

### 7. Add workflow chaining and gallery sharing

- **Objective:** compose portable workflows only after contracts and validation exist.
- **Dependencies:** phase 4 package manifest plus completed execution state/recovery model.
- **Testing/acceptance:** explicit input/output schemas, dependency/cycle checks, conditional branch tests, safe import/review, version integrity and restart recovery.
- **Definition:** workflows can pass declared outputs to declared inputs and resume safely; untrusted shared packages cannot self-grant permissions.

## Priorities, blockers and timing

### Critical blockers

- Router-backed agentic engine is not connected to the UI/API path.
- Current live Gemini/model-provider status is unverified in this audit; older documentation includes time-bound failures and successes.
- Full regression and browser/security/recovery release evidence was not freshly collected.
- Workflow package portability does not yet establish fresh-machine execution with dependency checks.

### High-risk tasks

- Switching execution engines without losing permission, approval, snapshot, status and recovery behavior.
- Live cloud provider requests with user document context and provider-specific retention/quota behavior.
- Hosted Supabase multi-user security and external process filesystem race handling.
- OAuth credential lifecycle and write scopes for future application connectors.

### Quick wins

- Correct routing telemetry to report only candidates actually attempted and persist per-attempt outcomes.
- Add API-level tests proving which engine the workflow UI route invokes.
- Add a concise model readiness report that distinguishes config, connection and successful generation.
- Re-run existing mocked suites under the documented fixture restoration process before accepting more implementation.

### Tasks not to start yet

- Do not implement a second workflow planner or audit system; existing modules already cover those concepts.
- Do not start chained workflows before export/import compatibility and execution recovery are defined.
- Do not claim a productivity connector based on placeholder OAuth environment settings.
- Do not call the MVP production-ready before current model, full regression, browser, recovery and target-deployment gates pass.

## Final MVP and production-readiness assessment

The local MVP has substantial implemented capability, especially around file workflow packages, permission-scoped execution, review, audit and rollback. Some features are strongly evidenced in source and existing focused tests, but this audit only reran two read-only checks. The hybrid router and agentic engine are separate from the currently connected UI agent path, external app integrations are absent, workflow portability is incomplete, and live model availability was not established here. Treat FlowPack as an advanced local prototype/MVP; do not describe it as production-ready or as a fully integrated hybrid-model agent until the above gates are closed.
