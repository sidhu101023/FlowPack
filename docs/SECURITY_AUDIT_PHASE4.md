# Phase 4 security audit and implementation record

## Initial audit findings

- The dashboard called `/api/agent`; the active server process predated that route and returned an HTML 404 page. The frontend then parsed it as JSON. API routing now returns structured JSON 404/errors, and the frontend reports invalid response types safely.
- Path grants, protected paths, symlink-aware canonicalization, delete approval, run snapshots and an append-only application audit ledger already existed.
- Gaps included approvals without immutable action binding, inconsistent specialized action permission checks, registry execution without a mandatory authorization callback, undo that could overwrite newer user data, and model-visible file text without an untrusted-data marker.

## Current enforcement

- Workflow installs persist reviewed READ, WRITE and DELETE path grants plus nine explicit operation permissions. New/legacy workflows use restrictive defaults for move, copy, delete, rename and document generation. Backend guards enforce the policy independently of browser state or model output.
- Tool calls pass through schemas, context validation, a backend permission callback, dynamic risk classification and execution limits. Installed grants are refreshed before each tool call so revocation takes effect for subsequent operations.
- Risk is recalculated from the operation and scope. Reads are low, creation/copy/generation are medium, move/rename/delete and overwrites are high, and large/broad batches or threshold-exceeding file scopes are critical. High and critical operations require approval.
- Approval records bind execution, local principal, tool, exact arguments, source/destination, risk, fingerprints, status and expiry. Approval is consumed once and the operation is revalidated before execution.
- Filesystem access uses the existing sandbox guard, canonical real paths, Windows-aware comparisons, symlink/junction resolution and protected-resource checks. Protected resources include application internals, `.git`, dependency and trash directories, environment secrets, credentials and private-key formats.
- Deletes go to recoverable trash. Snapshots capture writes, overwrites, moves and folder creation. Undo checks the current expected state and skips conflicting or nonempty targets instead of overwriting newer user changes.
- Mutation paths write an audit intent before the filesystem change and append a completion record after verification. Audit persistence failure before mutation blocks the operation. File/document content and secret values are omitted from audit summaries. Gemini receives file text/document structures inside explicit untrusted-data delimiters.
- Local API requests are rate limited per client address; execution and approval mutations use a tighter window and receive structured JSON 429 responses.
- Cloud persistence endpoints verify bearer tokens through Supabase Auth and derive the owner ID from the verified user. Repositories scope access by that owner, and the migration applies owner RLS. Local workflow/execution endpoints remain separate and bind to a trusted local single-user principal; they are not a multi-user cloud execution service.
- Filesystem mutations now use canonical-path keyed locks for source, destination, and parent directories. Keys are acquired in sorted order and released in `finally`, so same-file/same-directory mutations serialize while unrelated paths can proceed concurrently. Move, copy, delete, report, spreadsheet, and folder creation paths use the lock helper.
- Additional protected resources use a Zod-validated configuration persisted in FlowPack data. Rules can add protected directories, files, extensions, and filename patterns; mandatory protections remain hard-coded and cannot be removed. Invalid updates are rejected atomically and valid updates are audited.
- Local audit appends are fsynced and hash chained. Each mutation intent has an operation ID. A failed completion append is exposed as an uncertain audit outcome, and `POST /api/security/audit/reconcile` idempotently marks orphaned intents unresolved when the recorded metadata cannot safely prove success or failure.
- A UTF-8/mojibake scanner now checks 53 source and documentation files. The Gallery, Execution Monitor, and Audit History were inspected in Chrome after the final text fixes, including the Marathi audit translation.

## Verification scope and limits

- `npm.cmd test` covers HTTP/API behavior, real temporary filesystem permission checks, protected paths, risk thresholds, lock serialization and independent-path concurrency, audit intent failure, uncertain completion and reconciliation, symlink/junction escape handling, tool execution, context, rollback and mocked persistence.
- `npm.cmd run test:gemini` was run against the configured live Gemini model and completed a real read-only `list_files` task.
- Hosted Supabase RLS and two-user cross-account isolation are not verified by these local tests. Cloud route authentication/ownership code and mocked repository tests are present, but a live multi-user deployment is not ready until the hosted RLS checks pass. FlowPack’s local filesystem API remains a trusted local single-user boundary.
- Same-process mutation conflicts are serialized and tested. Hostile external-process races, directory replacement during a syscall, and interrupted process-level copy/move recovery are not fully covered; Node.js path-based APIs cannot provide descriptor-relative protection against every external swap. Orphaned audit intents currently reconcile to `unresolved` unless a durable completion record exists; the reconciler does not infer filesystem state.
- Protected-resource configuration additions and validation are tested. User rules persist locally; remote multi-user administration of those rules is intentionally not implemented.
- Unsupported OS-specific behaviors are reported as skipped when Windows disallows creating a symlink/junction in the test environment.
