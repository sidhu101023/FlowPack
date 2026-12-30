# Supabase setup

FlowPack remains local-first. Workflows, installations, executions, audit history, and files continue to use local storage. Supabase is used by the explicit cloud persistence foundation and by Google integration identity and encrypted Google credential storage; it is not required for ordinary local use.

## Create a project and configure credentials

1. Create a project in the Supabase dashboard.
2. In **Project Settings → API**, copy the project URL, publishable/anon key, and service-role key.
3. Put them only in the backend root `.env`:

   ```env
   SUPABASE_URL=https://your-project.supabase.co
   SUPABASE_ANON_KEY=your_supabase_publishable_or_anon_key
   SUPABASE_SERVICE_ROLE_KEY=your_supabase_service_role_key
   ```

   The service-role key is privileged and stays backend-only. It is used by the Google credential and OAuth-state repositories. Neither the service-role key nor the anon key is returned to browser code; the backend uses both for integration session creation, verification, and user-scoped clients.

## Google integration identity

Google Drive uses a Supabase anonymous Auth identity for each browser profile. FlowPack creates that identity only when the Google Drive integration is opened; normal local workflows do not sign in to Supabase or depend on a Supabase connection. The backend stores the Supabase session in an encrypted, `HttpOnly`, same-site cookie and refreshes it server-side. Supabase access and refresh tokens are not returned to browser JavaScript or stored in local storage. The backend binds Google OAuth state and encrypted credentials to the verified Supabase user ID. No FlowPack login or registration screen is provided.

In the Supabase dashboard, enable **Allow anonymous sign-ins** under Auth settings. Anonymous sign-ins use the authenticated Postgres role, so review the RLS policies before enabling the feature. Supabase recommends CAPTCHA protection for public anonymous sign-in endpoints; configure CAPTCHA if this app will be exposed publicly. The session cookie is encrypted with `CONNECTOR_CREDENTIAL_ENCRYPTION_KEY`; that key must remain backend-only. Clearing browser cookies or switching browser profiles creates a different integration identity and will not recover the previous anonymous identity.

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

Google integration endpoints use the backend-managed session cookie. The backend decrypts the cookie, verifies its access token with Supabase Auth, refreshes it server-side when needed, and takes the integration owner ID from the verified user; request bodies cannot choose an owner. The browser never receives the Supabase access or refresh token. Local JSON-backed workflow and execution routes continue to work without Supabase Auth. The current app does not expose the optional `/api/persistence/*` cloud persistence foundation in its main local workflow flow.

Use two separate browser profiles to create distinct anonymous integration identities. Connect different Google accounts and confirm each profile sees only its own connection. Automated local tests use mocked auth and do not prove hosted anonymous sign-in, OAuth, or RLS behavior.

## Local-first behavior and privacy

The existing `data/*.json` stores remain the app's local source of truth. New `/api/persistence/*` endpoints are explicit cloud operations and return an error if Supabase is unavailable; they do not silently fall back or claim a cloud write succeeded. This task does not add background synchronization or an outbox, so existing local records are not automatically copied to Supabase. A later synchronization feature must use stable IDs, idempotent upserts, and a recoverable local outbox.

Only metadata and bounded summaries should be passed to repositories. Repository validation rejects sensitive content/credential fields and absolute `target_path` values. Never pass file bytes, full document contents, access tokens, service credentials, generated reports, or temporary file contents. `user_workspaces` stores an opaque identifier and permission metadata only; actual local file operations must still be independently checked by FlowPack's local sandbox guard.
