# Execution Reliability — Milestone 3

## Reliability guarantees

Agentic actions already receive an action ID, expected result, actual result, status, independent filesystem verification, timestamps, and failure details through `src/agentic/observationEngine.js`. A successful tool return is not sufficient for completion.

Before a mutating tool commits, `src/agentTools.js` records and durably persists the original state, paths, contents, and action ID in the execution snapshot. If persistence fails, the operation fails closed before mutation. The execution engine records the surrounding action and verification events in the immutable audit ledger.

Keep leaves the verified filesystem state in place. Undo uses reverse snapshot order, checks content and destination conflicts, refuses unsafe overwrites, and reports skipped recovery items instead of damaging newer or unrelated files.

At startup, `src/executionRecovery.js` finds incomplete persisted executions and marks them `recoveryRequired` / `requires_review`. It never blindly replays a tool call. A user can inspect the last durable action and filesystem state before using existing resume controls.

Path mutations continue to use `withPathLocks`; lock release is protected by `finally`, including failures. Permissions, protected resources, approvals, Tool Registry validation, audit intents, and snapshots remain authoritative.

## Testing

The dedicated reliability suite is `npm run test:reliability`. It uses unique sandbox paths and cleans its files and snapshot afterward. It verifies pre-mutation snapshot persistence, fail-closed snapshot failure, keep/undo behavior, conflict-safe restoration, conservative restart recovery, recovery audit events, lock release, concurrent writes, and final filesystem verification.

The full regression command is `npm.cmd test`. In the completed verification run, encoding, HTTP workflow, security, Agent, context, persistence, and all 20 Agentic Intelligence scenarios passed. `tests/security-verify.js` reports the symlink/junction case as skipped because this Windows environment cannot create those links; that is an environment limitation, not a passed test.

Provider and security suites remain separate. Live providers are not required for reliability tests.

Known environment limitation: Windows OneDrive may deny hard-link publication in the legacy Agent test path, and this environment cannot create symlink/junction fixtures. The report output path has a safe `COPYFILE_EXCL` fallback for hard-link `EPERM`/`EXDEV`; symlink/junction coverage remains explicitly skipped when link creation is unavailable.
