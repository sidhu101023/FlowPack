# Hybrid Model Router Integration Report

## Previous architecture and bypass

The application had a Hybrid Model Router and an agentic model adapter, but the user-facing workflow in `src/agent.js` selected a direct Gemini or Ollama client. That meant the main Agent could bypass routing, capability checks, and fallback. The workflow Planner also had a separate provider selection path. `src/agentic/engine.js` was present but was not the execution engine used by the main `/api/agent` and workflow Agent routes.

## Files changed

- `src/models/hybridRouterClient.js` adapts the existing router to the Agent and planner client interface. It preserves full conversation contents, tool declarations, task context, and provider tool responses for every inference attempt; it converts provider failures into explicit errors with routing metadata.
- `src/agent.js` makes the router client the default for main Agent tasks, derives local-only policy from the original instruction, records model selection/fallback/failure in task timeline and audit events, and records generated paths and tool counts at actual guarded execution time.
- `src/models/hybridModelRouter.js` applies configured capability and task eligibility, excludes disabled/unconfigured/unavailable/cooldown models, limits local-only requests to Ollama, records generation verification only after successful inference, and reports attempted candidates and fallback outcome.
- `src/models/modelManager.js`, `src/models/modelRegistry.js`, `src/providers/ollamaProvider.js`, and `src/providers/openRouterProvider.js` support the router’s configured providers, tool calls, error handling, and status reporting.
- `src/planner.js`, `src/planning/collegeSubmissionPlanner.js`, and `src/runner.js` route workflow planning through the same router and expose the decision in the run log.
- `src/services/geminiService.js` now uses the hybrid router for its text generation helper. The legacy `src/routes/aiRoutes.js` is not mounted by `server.js`.
- `tests/hybrid-router-integration-verify.js` covers the actual HTTP workflow route with deterministic mocked providers and planner routing. `tests/providers/provider-unit.js` covers provider request and response behavior.
- `package.json` includes the router integration test in the standard test command.

## Actual application execution flow

**User → FlowPack UI → `/api/workflows/:id/agent-run` or `/api/agent` → `src/agent.js` → `HybridRouterClient` → `hybridModelRouter` → `modelManager` → eligible Ollama/OpenRouter provider → Agent response → registered `ToolRegistry` execution with permission/risk/approval checks → snapshots and verification → audit ledger and task timeline.**

The workflow Planner and College Submission Planner call `HybridRouterClient` as well. The present main UI uses the existing `src/agent.js` workflow engine. The separate `src/agentic/engine.js` is not a second active HTTP execution path; its adapter also uses the same Hybrid Model Router when that engine is invoked.

## Model selection and fallback

The router classifies each request by task type and complexity, honors configured task preferences, and filters candidates by enabled state, valid configuration, task support, required capabilities, availability, and cooldown. Agent requests with tool declarations require `tool_calling`. Requests explicitly described as local-only, offline, or no-cloud are constrained to Ollama. Other eligible requests can use local or OpenRouter models according to task preference and configured eligibility.

The router tries eligible candidates in order. Each attempt receives the same original Agent conversation, workflow instructions, tool declarations, and tool results. Successful inference marks that model generation-verified; presence in config alone does not. Provider failures are recorded, authentication/rate-limit failures enter cooldown, and an all-candidates failure returns an explicit failed result without a fabricated response. UI task timeline and audit records include selected model/provider, task type, reason, attempts, fallback, and final outcome without exposing credentials.

## Safety features preserved

Model output remains a proposal. Every filesystem tool call goes through the existing registered tool system and current workspace grants, path validation, risk classification, approval binding, and exact-action approval handling. Tool calls do not execute unrestricted filesystem operations. Snapshot creation, audit events, execution verification, cancellation/pause, recovery, Keep, and Undo remain in the existing execution paths. The integration test exercises a real HTTP workflow endpoint with mocked model responses and confirms that a local-only task does not call the cloud provider.

## Tests executed

All provider and router checks use mocked providers; they do not establish live provider connectivity.

- `npm.cmd run test:providers` — passed: `Model provider unit verification passed (mocked HTTP only).`
- `npm.cmd run test:router` — passed: real HTTP workflow route reached the router; local-only routing, fallback, full-context preservation, guarded tool execution, routing audit/timeline, and planner routing checks passed.
- `npm.cmd test` — passed. It includes the UTF-8 scan, provider units, router integration, HTTP/regression verification, sandbox/security verification, Agent verification, context verification, persistence verification, and all 20 agentic scenarios.
- During the first full run, Agent verification exposed missing generated destination tracking and premature tool-call counting around approval. Both were corrected in `src/agent.js`; the full suite was rerun and passed.

## Live provider connectivity

No live inference or endpoint health check was performed. Provider behavior and router fallback were verified with deterministic mocks only. No claim of live Ollama or OpenRouter connectivity is made.

## Remaining limitations

- The legacy `src/routes/aiRoutes.js` is not mounted by the application server. If it is mounted in a future change, its service helper routes through `HybridRouterClient`, but the route has no separately tested HTTP integration in this milestone.
- Live availability depends on the configured Ollama endpoints and OpenRouter credentials at runtime. This report does not verify those endpoints or credentials.
- The main HTTP workflow continues to use the existing `src/agent.js` engine; the separate agentic engine is not wired into these routes.
