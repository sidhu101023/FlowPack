# Workflow Experience — Milestone 4

## User flow

1. Open Gallery and select an installed workflow.
2. Choose a folder from the backend-provided approved-folder list.
3. Enter the requested operation description.
4. Launch once; the backend rejects a duplicate active execution for the same workflow and folder.
5. Monitor the real persisted task status, execution ID, phase, current action, action counts, approvals, verification result, recovery state, and audit timeline.
6. Approve or deny pending actions through existing backend approval endpoints.
7. After completion, choose Keep or Undo All. Undo reports any conflict or skipped recovery rather than overwriting newer data.

## APIs

The existing `/api/workflows`, `/api/workflows/:id/agent-run`, `/api/executions/:id`, `/api/executions/:id/approve`, `/api/executions/:id/deny`, `/api/executions/:id/cancel`, `/api/agent/:id/keep`, and `/api/agent/:id/undo` endpoints remain the execution path. No parallel execution engine was introduced.

## Error handling and security

The UI disables launch while an execution is active and displays backend validation errors. The backend independently validates installation, selected target paths, READ/WRITE grants, action permissions, approval state, and duplicate active executions. Filesystem operations remain behind the Tool Registry, Permission Engine, locks, snapshots, and audit ledger.

## Verification

The workflow experience uses actual task and execution records; it does not fabricate progress. College Submission Organizer and Weekly Progress Report compatibility are covered by the Agentic Intelligence suite. Reliability, security, and regression commands are documented in the final completion report.

## Known limitations

Live end-to-end model execution depends on the configured providers being reachable and generation-verified. Recovery-required executions are intentionally presented for review and are not replayed automatically.

## Deterministic browser testing

The existing College fixture is `sandbox_demo/Dummy_data/college_unorganized_data`. It contains the repository's supplied college submission files and must be copied to an isolated sandbox workspace before a test. The deterministic browser path is opt-in only:

```powershell
$env:FLOWPACK_DETERMINISTIC_TEST_MODE = 'true'
$env:PORT = '3457'
npm.cmd start
```

In this mode, `/api/workflows/:id/agent-run` uses the existing Agentic Engine with its deterministic adaptive planner only for installed targets under `./sandbox_demo/`. It still uses the existing action schemas, Tool Registry, permission checks, approvals, snapshots, audit ledger, and verification. Production mode is unchanged; Gemini/model-backed execution remains the default. The mode is not exposed as a normal UI setting.

The deterministic server instance could not be browser-verified in the current environment because the test process did not bind its isolated port. Live browser verification therefore remains separate from the passed unit, reliability, security, and Agentic suites.

### Server process note

## Final live-browser verification (2026-12-28)

The already-running browser-visible server at `http://127.0.0.1:3456` was used; no second server was started. Gemini was active (not deterministic mode), using `gemini-3.5-flash-lite`.

| Journey | Result | Evidence |
|---|---|---|
| College launch and folder selection | PASS | Browser selected `./sandbox_demo/m4_final_college_726b3a2f`; execution `agent-331332a6-824` started. |
| Real Gemini planning/context discovery | PASS | Browser showed context review, `context confirmed`, adaptive tool requests, and audit events; 19 files and 3 folders were scanned. |
| College filesystem mutation | BLOCKED | Gemini reached the configured 16-turn limit after read-only inspection; no output workspace was created or modified. |
| Approval/denial | BLOCKED | No mutation reached an approval gate in this run. A stale recovered task exposed a denial compatibility bug; a minimal defensive fix was added to `src/agentic/engine.js`, but the persistent server was not restarted during this verification. |
| Keep/Undo | BLOCKED | No completed live mutation was available. |
| Interrupted execution/recovery | PASS for observation | Browser displayed recovery-required state and stated that no action was replayed. |
| Weekly Progress Report Generator | BLOCKED | Not run in this live verification. |
| Execution Monitor and Audit History | PASS | Browser displayed real execution ID, status, counts, Gemini audit timeline, and safe-stop state. |

The isolated input copy was `sandbox_demo/m4_final_college_726b3a2f`; the original fixture was not modified. The isolated output path `sandbox_demo/m4_final_output_726b3a2f` remained absent/empty. These results do not satisfy Milestone 4 completion criteria; the milestone remains PARTIALLY COMPLETE pending a mutation-capable live Gemini run, approval/denial, Keep/Undo, and Weekly browser verification.

FlowPack must be launched from a persistent process/session visible to the browser. A short-lived automation shell can print the startup banner while its child process is later terminated or isolated from the browser, producing a misleading timeout. Use `npm.cmd run dev` or `npm.cmd start` from a persistent terminal. The server now reports sanitized listener errors, including port conflicts, instead of failing silently.

## Post-fix verification after server restart (2026-12-28)

After applying the targeted fixes (cross-process audit ledger lock in `src/storage.js`, relinking the forked historical hash chain with backup `data/audit_ledger.pre_m4_lock_backup.jsonl`, read-batching / turn-limit planning guidance in `src/agent.js`, and newest-first sorting for Recent execution events in `public/app.js`), the old process on port `3456` was stopped and restarted via `npm.cmd run dev` (`gemini-3.5-flash-lite` active).

| Journey | Result | Evidence |
|---|---|---|
| College Submission Organizer (real Gemini) | PASS | `agent-3e99a2fa-26e` on isolated copy `./sandbox_demo/m4_final_college_726b3a2f` -> `./sandbox_demo/m4_final_output_726b3a2f`. Batched 14 read calls, proposed 6 `create_folder`, 19 `copy_file` (disambiguating `c_chapter1_Random.txt` / `c_chapter1_Working.txt`), and `generate_report`. All 20 output files verified on disk; original 19 fixture files untouched. |
| Plan review and confirmation | PASS | Separate `Accept Plan` / `Deny Plan` gates enforced before every write batch. |
| Keep and Audit History | PASS | `Keep` on `agent-3e99a2fa-26e` added it to the top of Kept Workflow History in Audit History. |
| Weekly Progress Report Generator (real Gemini) | PASS | `agent-29f8b2ce-f7b` on isolated `./sandbox_demo/m4_weekly_in` -> `./sandbox_demo/m4_weekly_out/weekly_summary.md` generated verified English & Marathi summary alongside untouched sentinel `unrelated_keep_me.txt`. |
| Undo All (isolated) | PASS | `Undo All` on `agent-29f8b2ce-f7b` reverted 1 change (`weekly_summary.md` removed) and preserved `unrelated_keep_me.txt` (`DO_NOT_TOUCH_SENTINEL`). |
| Exact-action Overwrite Deny | PASS | `agent-866acfd5-904` stopped at high-risk exact-action gate (`This operation is classified as high risk.`); clicking `Deny` recorded `approval_denied` and preserved `PRE_EXISTING_WEEKLY_ORIGINAL`. |
| Exact-action Overwrite Approve | PASS | `agent-4ffb2c8f-835` triggered `approval_required`, clicking `Accept` recorded `approval_granted` and wrote verified `weekly_summary.md`. |
| Interrupted execution & recovery review | PASS | When `node --watch` restarted the server mid-finalization of `agent-4ffb2c8f-835`, FlowPack detected the incomplete execution on startup, recorded `AGENT_RECOVERY_REQUIRED`, displayed `Recovery review required: Execution was incomplete when FlowPack started; no action was replayed automatically.`, and `Stop` transitioned it cleanly to `cancelled` with `cancel_requested`. |
| Audit History recent events order | FIXED (reload not re-verified in browser) | `public/app.js` previously called `.slice(-30)` on newest-first `state.agentTasks`, displaying only older `12/26/2026` events. Fixed to sort descending by `event.at` and take `.slice(0, 30)`. Browser subagent hit quota (`429`) before reloading that tab. |

### Compatibility note

`src/agentic/engine.js` already contained defensive initialization `if (!Array.isArray(task.approvalHistory)) task.approvalHistory = [];` in both `approveAgenticAction` and `denyAgenticAction` for older persisted executions. No additional change was needed in `src/agentic/engine.js`.

### Regression checks

Executed after the targeted fixes:
- `npm run test:reliability` — PASSED
- `npm run test:agentic` — PASSED (all 20 scenarios)
- `node tests/security-verify.js` — PASSED (symlink/junction escape check skipped on Windows OneDrive)
- `node tests/agent-verify.js` — PASSED
- `npm.cmd test` — PASSED (all 7 checks)

Original mock dataset (`sandbox_demo/Dummy_data/college_unorganized_data`) remains intact (19 files).
