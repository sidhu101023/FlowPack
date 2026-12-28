# FlowPack — Agentic Intelligence Engine (Milestone 2)

FlowPack's Agentic Intelligence Engine (`src/agentic/`) implements a structured, observable, permission-enforced agentic lifecycle that reuses the existing `ToolRegistry`, `sandboxGuard`, `riskPolicy`, `pathLocks`, `contextManager`, `agentMemory`, `storage` (snapshots & audit ledger), and `hybridModelRouter`.

## Modules

- `src/agentic/limits.js` — Configurable limits (`maxPlanningIterations`, `maxReplanAttempts`, `maxActionCount`, `maxModelAttempts`, `maxExecutionDurationMs`, `maxRepeatedActionFailures`) and action-signature anti-loop checks.
- `src/agentic/requestUnderstanding.js` — Converts natural-language requests into structured representations (`objective`, `sourcePaths`, `destinationPaths`, `requiredOperations`, `restrictions`, `expectedFinalState`, `ambiguities`, `missingInformation`, `needsClarification`). Never invents paths or requirements.
- `src/agentic/environmentInspector.js` — Deterministic inspection before planning using existing workspace scanning, classification, and bounded document analysis. Detects files, folders, empty files, empty folders, extension counts, duplicate filenames, duplicate content groups (SHA-256), existing destination conflicts, protected resources, and inaccessible paths without sending raw file bodies to cloud models.
- `src/agentic/actionSchema.js` — Zod schemas and strict validator for structured plan actions (`CREATE_FOLDER`, `READ_FILE`, `SEARCH_FILES`, `COPY_FILE`, `MOVE_FILE`, `RENAME_FILE`, `DELETE_FILE`, `GENERATE_REPORT`, `VERIFY_FILE`, `CUSTOM_REGISTERED_TOOL`). Rejects shell/code tools, unknown tools, invalid arguments, out-of-grant paths, missing dependencies, and dependency cycles. Automatically promotes risk levels and approval requirements using `riskPolicy`.
- `src/agentic/toolSelector.js` — Selects registered tools from the existing `ToolRegistry` based on action type, file extension/capabilities, permissions, and Zod schema validation.
- `src/agentic/modelAdapter.js` — Decouples model routing/fallback from planning logic by wrapping `src/models/hybridModelRouter.js`. Records every routing decision honestly and never fabricates responses when models are unavailable.
- `src/agentic/dynamicPlanner.js` — Generates dynamic plans from inspected state (via model when available and valid, or explicitly flagged deterministic adaptive planning) and executes failure analysis + safe replanning (`rename_non_colliding_destination`, `disambiguate_duplicate_filename`, `substitute_registered_tool`, `skip_branch`). Blocks identical repeated failed actions.
- `src/agentic/observationEngine.js` — Captures tool results, independently verifies actual filesystem state after every mutating action (never assuming success because a tool did not throw), classifies failure categories, and performs final outcome verification including `preserve_originals` invariants.
- `src/agentic/engine.js` — Orchestrates the complete lifecycle, persists state via `agentMemory`, records immutable audit events and rollback snapshots, enforces approval gates, and supports safe pause/resume/cancel/approve/deny.

## Agent Lifecycle

1. `REQUEST_UNDERSTANDING` — Parse intent, constraints, paths, and missing info. Pause with `awaiting_clarification` if essential inputs are missing.
2. `ENVIRONMENT_INSPECTION` — Scan actual authorized workspace and destination state deterministically.
3. `STATE_ANALYSIS` — Summarize empty files, duplicates, conflicts, unsupported files, protected/inaccessible resources, and uncertain classifications.
4. `DYNAMIC_PLANNING` — Generate a structured plan with explicit dependencies, expected results, risk levels, and approval flags.
5. `PLAN_VALIDATION` — Enforce Zod schema, action count limit, no shell/code tools, registered tools only, cycle-free dependency graph, path permissions, and risk promotion.
6. `TOOL_SELECTION` — Select the best permitted registered tool for each ready action.
7. `PERMISSION_CHECK` & `APPROVAL_REQUIRED` — Re-check installed grants and protected resources; pause for approval on high/critical/destructive actions (`DELETE_FILE`, overwrites).
8. `ACTION_EXECUTION` — Execute strictly through `ToolRegistry` + `createAgentTools` + `pathLocks` + snapshots + audit intent logging.
9. `RESULT_OBSERVATION` — Compare actual outcome against `expectedResult` and independently verify disk state.
10. `FAILURE_ANALYSIS` & `REPLANNING` — On failure, analyze category and affected dependents, produce a validated safe alternative plan without repeating the identical failed action, and continue safely.
11. `FINAL_VERIFICATION` — Verify every active action on disk plus request invariants.
12. `EXECUTION_SUMMARY` — Persist final summary and audit trail.

## Safety & Execution Integrity

- Models never directly execute filesystem operations or shell commands.
- Existing `sandboxGuard`, `protectedResourceConfig`, `pathLocks`, approval records, `audit_ledger.jsonl`, and `data/snapshots/` remain authoritative.
- Duplicate filenames are disambiguated rather than overwritten.
- Existing destination files are preserved without silent overwrite.
- `DELETE_FILE` always forces `high` risk and explicit user approval, and moves files to recoverable `.flowpack-trash`.
- `src/agentTools.js` retains atomic exclusive creation for new report/spreadsheet files with a safe `COPYFILE_EXCL` fallback when `fs.promises.link` returns `EPERM`/`EXDEV` (e.g., Windows OneDrive).

## API Endpoints

Existing `/api/agent/*`, `/api/executions/*`, `/api/runs/*`, and `/api/router/*` endpoints remain unchanged. New opt-in endpoints:

- `POST /api/agentic/run`
- `GET /api/agentic/:id`
- `POST /api/agentic/:id/approve`
- `POST /api/agentic/:id/deny`
- `POST /api/agentic/:id/resume`

## State Persistence & Observability

Execution state is stored in `data/agent_tasks.json` via `src/agentMemory.js`. `publicTask()` strips internal `_inspection`, `grants`, `contents`, and raw file/report bodies while exposing:

- `phase`, `plan`, `currentAction`, `currentTool`
- `completedActions`, `failedActions`, `pendingActions`
- `replanHistory`, `modelDecisions`, `lastFailure`
- `approvalRequirements`, `finalVerification`, `executionSummary`

The Execution Monitor (`public/app.js`) renders these fields when present. Audit events recorded to `data/audit_ledger.jsonl` include `AGENT_PHASE_CHANGED`, `AGENT_REQUEST_UNDERSTOOD`, `AGENT_ENVIRONMENT_INSPECTED`, `AGENT_PLAN_VALIDATED`, `AGENT_PLAN_REJECTED`, `AGENT_MODEL_DECISION`, `AGENT_TOOL_SELECTED`, `AGENT_ACTION_OBSERVED`, `AGENT_ACTION_FAILED`, `AGENT_REPLAN_TRIGGERED`, `AGENT_REPLAN_VALIDATED`, `AGENT_LIMIT_REACHED`, and `AGENT_FINAL_VERIFIED`.

## Configuration Limits

| Environment Variable | Default | Purpose |
| --- | ---: | --- |
| `AGENT_MAX_PLANNING_ITERATIONS` | `8` | Maximum planning/replanning iterations |
| `AGENT_MAX_REPLAN_ATTEMPTS` | `3` | Maximum dynamic replan attempts |
| `AGENT_MAX_ACTIONS` / `AGENT_MAX_TOOL_CALLS` | `40` | Maximum actions per execution |
| `AGENT_MAX_MODEL_ATTEMPTS` | `3` | Maximum model fallback attempts per request |
| `AGENT_MAX_EXECUTION_TIME` | `600000` | Maximum duration in milliseconds |
| `AGENT_MAX_REPEATED_FAILURES` | `1` | Threshold preventing repeat of identical failed action |

## Testing

Run the full automated suite (zero live cloud/Ollama calls required):

```bash
npm test
npm run test:providers
```

Run only the Milestone 2 Agentic Intelligence suite (all 20 scenarios + workflow compatibility tests):

```bash
npm run test:agentic
```

## Known Limitations

- The three configured Ollama LAN endpoints are currently unreachable from this host.
- Live cloud models (`Gemma` rate-limited, `Nemotron Ultra` upstream error) are not assumed available; `config/models.json` keeps unverified models ineligible until verified.
- Windows OneDrive blocks symlink/junction creation in `tests/security-verify.js` (skipped gracefully).
- `engine.js` does not auto-resume an in-flight model HTTP request across a full process crash, though persisted plan/action state supports safe manual resumption via `/api/agentic/:id/resume`.
