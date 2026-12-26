# FlowPack implementation roadmap

## Phase 1 — Foundation and Gemini connectivity
- Root-level environment configuration; never expose the API key to browser code.
- Gemini SDK service, health route, request validation, and smoke test.
- Preserve the existing Express application and UI.

## Phase 2 — AI planner
- Inventory only user-approved workspace roots.
- Send a bounded file/folder manifest to Gemini (not unrestricted filesystem access).
- Require schema-validated JSON plans with explicit operation types and relative paths.
- Validate every proposed path and operation in application code; Gemini output is untrusted.

## Phase 3 — Execution and safety
- Execute only allowlisted operations through a guarded filesystem adapter.
- Dry-run first; require explicit user approval for overwrite, move, delete, external actions.
- Snapshot reversible changes; append audit events; support rollback.
- Add limits, timeouts, cancellation, and tests.

## Phase 4 — Portable workflows and verification
- Versioned .flow.json schema, import/export validation, and workflow-specific execution.
- Rebind declared folder variables to each user's approved workspace.
- Chain workflows through explicit input/output contracts.
- Test fresh-profile and second-machine setup using synthetic fixtures.

## Important
Gemini proposes plans; it must never receive direct unrestricted filesystem or shell access.
A successful API call is not proof that a workflow was executed.
