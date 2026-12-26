# Supabase setup

This document prepares cloud persistence for authenticated FlowPack users. The current local JSON stores remain active and are not replaced. Supabase stores metadata, workflow definitions, execution state, safe summaries, events, snapshots, and audit records; it never receives the user's documents or performs local filesystem authorization.

## Create a project and configure credentials

1. Create a project in the Supabase dashboard.
2. In **Project Settings → API**, copy the project URL, publishable/anon key, and service-role key.
3. Put them only in the backend root `.env`:

   ```env
   SUPABASE_URL=https://your-project.supabase.co
   SUPABASE_ANON_KEY=your_supabase_publishable_or_anon_key
   SUPABASE_SERVICE_ROLE_KEY=your_supabase_service_role_key
   ```

   The service-role key is privileged and must stay backend-only. `SUPABASE_ANON_KEY` is used to validate user JWTs and create per-request user-scoped clients. Persistence repositories use that user-scoped client so RLS remains in force. Current routes do not use the service-role client.

## Apply the schema

Before applying this migration to a non-empty project, inspect its existing tables and policies for name conflicts. The migration creates tables and does not drop or reset data. Apply `supabase/migrations/001_initial_schema.sql` in the Supabase SQL Editor or through your normal reviewed migration workflow. Do not run it against production without reviewing the SQL first.

Verify that these eight tables exist in the `public` schema:

- `profiles`
- `workflows`
- `executions`
- `execution_steps`
- `execution_events`
- `audit_logs`
- `user_workspaces`
- `execution_snapshots`

In **Database → Tables**, confirm Row Level Security is enabled on each. The migration includes owner policies using `auth.uid()`, parent-execution policies for child records, and no authenticated update/delete policy for audit logs. The service role bypasses RLS by design; application routes do not use it for user CRUD.

## Check connectivity

Start FlowPack, then request the non-mutating health route:

```powershell
Invoke-RestMethod -Uri 'http://127.0.0.1:3456/api/health/supabase'
```

It reports configuration, endpoint connectivity, and whether the `profiles` table is visible. A connected response with `schemaReady: false` means the migration has not been applied or the table is not exposed by the API schema. The endpoint never returns credentials.

## Authentication and ownership tests

Supabase Auth UI is not part of this change. Persistence endpoints require `Authorization: Bearer <Supabase access token>`. The backend verifies that token with Supabase Auth and takes `user_id` from the verified user; request bodies cannot choose an owner. Without a valid token, cloud persistence requests return 401. The local JSON-backed workflow and execution routes continue to work without Supabase Auth.

After configuring Supabase Auth and creating two test users, verify that each can create/read only their own workflows, executions, events, steps, workspaces, snapshots, and audit rows. Confirm user A receives no user B rows and cannot update or delete user B rows. Also confirm authenticated audit clients cannot update or delete audit records. Automated local tests use mocks and SQL policy inspection; they do not prove hosted RLS behavior.

## Local-first behavior and privacy

The existing `data/*.json` stores remain the app's local source of truth. New `/api/persistence/*` endpoints are explicit cloud operations and return an error if Supabase is unavailable; they do not silently fall back or claim a cloud write succeeded. This task does not add background synchronization or an outbox, so existing local records are not automatically copied to Supabase. A later synchronization feature must use stable IDs, idempotent upserts, and a recoverable local outbox.

Only metadata and bounded summaries should be passed to repositories. Repository validation rejects sensitive content/credential fields and absolute `target_path` values. Never pass file bytes, full document contents, access tokens, service credentials, generated reports, or temporary file contents. `user_workspaces` stores an opaque identifier and permission metadata only; actual local file operations must still be independently checked by FlowPack's local sandbox guard.
