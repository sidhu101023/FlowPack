# FlowPack Local-First Architecture

Each Local Agent owns a separate `FLOWPACK_DATA_DIR`. Installed workflows, installation metadata, execution history, agent tasks, snapshots, recovery state, permissions/approval records, and the append-only audit ledger are local to that directory.

Supabase remains available for authenticated workflow metadata CRUD and historical read access. New device-specific writes through `/api/persistence` are rejected with `LOCAL_ONLY_STATE`; local execution APIs remain the source of truth. Existing Supabase tables and records are retained and are not migrated or deleted.

The current Gallery is the local workflow catalog plus validated `.flowpack` import/export. A new shared Gallery table was not introduced. A Gallery import is validated, integrity-checked, previewed, approval-gated, and installed into the current Local Agent directory.

## Team setup

Each team member should use a separate data directory and local environment file:

```powershell
$env:FLOWPACK_DATA_DIR = "C:\FlowPack\data-member-a"
npm.cmd start
```

Do not share that directory. Keep personal credentials in the Local Agent process environment; never place them in workflow packages or commit them to Git. To test two agents on one machine, use `test-data\agent-a` and `test-data\agent-b` in separate processes. This proves directory isolation, not physical multi-laptop behavior.

Portable `.flowpack` packages contain workflow definitions and non-secret manifest metadata only. They exclude execution history, audit logs, snapshots, permissions, installation state, workspace data, credentials, and API keys.
