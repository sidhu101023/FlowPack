# FlowPack Project Overview

**Audit date:** 2026-12-29  
**Method:** Repository source inspection plus the two explicitly reported read-only checks below. No application workflow, live model request, or persistent-data test suite was run in this audit.

## Executive summary

FlowPack is a local-first Node.js application for packaging and running permission-scoped file workflows. It combines a static browser UI, an Express API, JSON workflow packages, local filesystem tools, model-assisted planning, execution review, an audit ledger, and file recovery. The product is more than a chatbot: it can inspect an authorized workspace, propose file operations, request approvals, execute guarded operations, verify filesystem state, and retain or undo results.

The strongest currently connected path is the workflow monitor backed by `src/agent.js`: it creates an execution for an installed workflow, scans an authorized target, uses the selected Gemini or Ollama client for tool calls, and exposes execution review and recovery routes. A newer, more general hybrid-router-backed engine exists in `src/agentic/engine.js`, but `server.js` does not import or dispatch to it. Its presence must not be interpreted as the model router driving the current UI workflow.

The app is a substantial MVP/prototype, not production-ready. Its working boundary is a local single-user filesystem process. Cloud persistence is a separately authenticated foundation; external productivity application connectors are absent. Current provider availability and live Gemini connectivity were not rechecked during this audit.

## What FlowPack is

FlowPack packages repeatable file tasks in versioned `.flow.json` documents and lets a user install a workflow after reviewing its filesystem grants. It targets people who repeatedly organize or process files and want an inspectable, reusable, reversible workflow. Repository examples include College Submission Organizer, Weekly Progress Report Generator, and Code Repo Setup (`workflows/*.flow.json`; catalog and synthetic fixture setup in `src/seed.js`).

### Problem it solves

It reduces repeated manual file organization and report-generation work while making the affected folders, operations, approvals, execution events, and undo path visible. Workflow definitions describe intended permissions and steps; backend checks remain authoritative. The application currently operates on local folders, not across third-party productivity apps.

### Current user experience

The browser UI is served from `public/` and implemented with static HTML/CSS/JavaScript (`public/app.js`; `package.json` has no frontend build script). Users browse the workflow library, import a JSON package, review/install grants, select a target, describe requested changes, review discovered context and proposed operations, approve or reject plans/actions, monitor events, then Keep or Undo. UI request points are visible in `public/app.js` around lines 904-910 and 1094-1292. Corresponding APIs are in `server.js` around lines 177-398 and 404-637.

## Application architecture

```mermaid
flowchart LR
  U[User] --> UI[Static browser UI\npublic/* and public/app.js]
  UI --> API[Express API\nserver.js]
  API --> WF[Workflow catalog and install grants]
  API --> A[Connected agent path\nsrc/agent.js]
  API --> R[Legacy workflow runner\nsrc/runner.js]
  A --> C[Context scan and document analysis\nsrc/context/*]
  A --> G[GeminiClient or OllamaClient\nsrc/geminiClient.js / src/ollamaClient.js]
  A --> T[Guarded filesystem tools\nsrc/agentTools.js]
  R --> P[Planner adapter\nsrc/planner.js]
  R --> T
  T --> S[Sandbox guard, locks, risk and snapshots]
  S --> FS[(sandbox_demo / configured WORKSPACE_ROOT)]
  A --> D[(Local JSON task/run/snapshot data)]
  T --> L[(Hash-chained audit ledger)]
  API -. separate foundation .-> SB[Supabase persistence routes/repositories]
  H[src/agentic/engine.js + hybridModelRouter] -. not wired into server routes .-> API
```

### Frontend

The frontend is a static application with no React/Vite layer (`README.md`; `package.json`). `public/app.js` handles gallery, permission modals, execution monitor, plan/context approvals, Keep/Undo, and history. The main workflow launch calls `POST /api/workflows/:id/agent-run` (UI around line 910, API in `server.js` 404-408).

### Backend and APIs

`server.js` is the application entry point (`package.json` main and start script). It serves the static UI and defines health, workflow import/install/permission review, legacy runs, agent executions, model APIs, security configuration, sandbox, history, and persistence endpoints. Local execution APIs explicitly use a trusted single-user process boundary (`server.js` 411-419). Cloud persistence is separately handled under `src/routes/persistenceRoutes.js` and repository modules, with bearer verification and owner-scoped queries; it does not synchronize local task JSON automatically (`src/persistence/authMiddleware.js`, `src/persistence/*`, `src/supabaseClient.js`, `docs/SUPABASE_SETUP.md`).

### Agent and Planner

The connected UI path is `startWorkflowAgentTask` in `src/agent.js` (around lines 198 onward), which checks an installed workflow and action grants, builds the request context, and runs a Gemini/Ollama function-calling loop. `startAgentTask` (around line 158) is the lower-level natural-language entry. The dedicated legacy `src/planner.js` does deterministic file mappings or calls Gemini/Ollama directly. The newer agentic path decomposes requests, inspects state, makes a validated dynamic plan, selects registered tools, executes with limits/approval, observes results, and may replan (`src/agentic/engine.js`, `requestUnderstanding.js`, `dynamicPlanner.js`, `toolSelector.js`, `observationEngine.js`). That engine is not connected to `server.js` in the inspected source.

### File management and safety

The tool system includes listing, metadata, text/document reads, search, folder creation, move/copy/rename/delete, report/spreadsheet generation, and organization operations (`src/agentSchemas.js`, `src/agentTools.js`, `src/toolRegistry.js`). File formats and output support are bounded by the actual helper implementations and dependencies in `package.json`; this is not arbitrary desktop control or shell access.

`src/sandboxGuard.js` resolves declared and real paths, enforces sandbox/workspace roots, protected resources, and workflow grants. `src/riskPolicy.js` classifies operations. `ToolRegistry.execute` requires a backend permission callback and blocks high/critical operations without approval (`src/toolRegistry.js` 12-39). Mutations use path locks (`src/pathLocks.js`), pre-mutation snapshots and audit intent/completion records (`src/agentTools.js`, `src/storage.js`). `src/executionRecovery.js` marks interrupted tasks for review rather than blindly replaying operations. Recovery does not prove the outcome of every process-level interrupted mutation.

## Complete lifecycle: College Submission Organizer

This example follows the connected agent UI path, not the unconnected agentic engine.

1. The user installs the workflow and approves READ/WRITE/action permissions. The catalog/import/install endpoints validate workflow package structure and grant paths (`server.js` 177-383; `src/sandboxGuard.js`).
2. The UI submits the installed workflow ID, target, and task description to `POST /api/workflows/:id/agent-run` (`server.js` 404-408; `public/app.js` around 904-910).
3. `startWorkflowAgentTask` requires an installed workflow and suitable grants, resolves a target inside the configured allowed workspace, and creates a persisted task (`src/agent.js` 198 onward; `src/agentMemory.js`).
4. Context inspection scans only authorized roots, classifies supported files, extracts bounded document content, calculates fingerprints, identifies duplicates/ambiguities, and produces an adaptive context snapshot (`src/context/workspaceScanner.js`, `fileClassifier.js`, `documentAnalyzer.js`, `contextManager.js`). Limits and incomplete-scan warnings are represented in the snapshot.
5. The user reviews/clarifies context through `/context`, `/clarify`, `/confirm-context`, or `/rescan-context` routes (`server.js` 428-443). A workflow-specific organization plan may be generated and validated (`src/planning/collegeSubmissionPlanner.js`; `/organization-plan` routes at 444-485). Plan approval is tied to the server-validated plan; client-supplied operation lists are rejected.
6. In the generic agent call path, the selected direct Gemini/Ollama client receives registered tool declarations. Model function calls are schema/path/grant checked by backend code; model output never grants itself filesystem access (`src/agent.js`, `src/agentSchemas.js`, `src/agentTools.js`). Existing-target overwrites and deletes can pause for approval.
7. The executor persists pre-mutation snapshot entries, writes an audit intent, takes a path lock, revalidates source/destination/grants, performs the operation, verifies resulting state, and writes completion/failure audit events (`src/agentTools.js`, `src/pathLocks.js`, `src/storage.js`, `src/agentic/observationEngine.js` for the newer engine). The workflow-specific approved organization plan has explicit execute/cancel/recover endpoints (`server.js` 487-538).
8. The user reviews task events/results and chooses Keep or Undo. Undo restores in reverse order when current content matches expected state, and skips conflicts rather than overwriting newer changes (`src/executionRecovery.js`, agent/organization recovery functions; `server.js` 524-538 and 586-619). Task state and snapshot records remain local JSON.

This is a code-path description. The full application or a live provider call was not executed for this audit.

## Existing integrations

| Integration | Repository evidence | Audit finding |
|---|---|---|
| Local filesystem | `src/agentTools.js`, `src/sandboxGuard.js` | Connected local tool surface with grants, guarded mutations, locks, snapshots and audit events. |
| Gemini | `src/geminiClient.js`, `src/agent.js`, `src/planner.js`; SDK in `package.json` | Real SDK request code exists; current live access was not tested in this audit. |
| Ollama | `src/ollamaClient.js`, `src/providers/ollamaProvider.js`, config | Real HTTP request code exists; current host/model availability was not tested in this audit. |
| OpenRouter | `src/providers/openRouterProvider.js`, model registry/manager | Real request implementation and mocked unit coverage; live network/inference not tested here. |
| Supabase | `src/supabaseClient.js`, `src/persistence/*`, `supabase/migrations/*` | Authenticated cloud persistence foundation; not a connected workflow execution store or verified hosted RLS deployment. |
| Drive/Gmail/Sheets/Docs/OneDrive/Office/Notion | `docs/INTEGRATIONS.md`; no connector implementation found | Not implemented. Placeholder environment names do not establish an integration. |

## Current limitations and audit evidence

- Current UI agent execution uses direct provider clients; it does not use `hybridModelRouter` (server route imports `src/agent.js`; `src/agent.js` selects a provider in `getClient`).
- Workflow packages and file tools are the product boundary. General computer use and external app actions are absent.
- Some workflow packages share file-focused execution/planning behavior; a package description alone does not prove every named workflow has a distinct end-to-end implementation (`src/runner.js`, `src/planner.js`, existing feature status review).
- Configured model entries do not prove a provider is reachable or an inference works. The model registry defaults `verified` to false unless explicitly set (`src/models/modelRegistry.js`).
- Local JSON persistence is active for executions. Supabase modules provide separately authenticated CRUD, not transparent synchronization.
- Process crash, OS race and hosted two-user RLS scenarios are not established by source presence alone. Existing `docs/EXECUTION_RELIABILITY.md` and `docs/SECURITY_AUDIT_PHASE4.md` also document limits.
- Audit run on 2026-12-29: `node scripts/check-text-encoding.js` passed for 102 files; `node tests/providers/provider-unit.js` passed with mocked HTTP only. No full regression, Gemini live test, current model live test, browser test, or hosted cloud test was run.

## Overall architecture assessment

FlowPack has a useful separation between workflow definitions, the UI/API, model-facing planning, guarded filesystem tools, and persistent execution records. Safety is applied in backend tool paths rather than relying on UI consent alone. The principal architectural issue is split ownership: a direct-provider agent/UI path and a separate hybrid-router agentic engine coexist without the router-backed engine serving the UI. The next architecture task should establish one supported execution path, connect the hybrid router where intended, and verify it end to end before describing the whole app as hybrid-model routed.
