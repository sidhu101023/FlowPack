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

## FlowPack accounts and local mode

Open `/account` to create an account, sign in, edit the supported `full_name` profile field, request password recovery, or sign out. Email and password requests go through the backend to Supabase Auth. The browser receives only an encrypted, `HttpOnly`, `SameSite=Strict` cookie; access and refresh tokens are not returned to browser JavaScript. Session refresh and JWT verification happen on the backend. Account mutations require a same-origin request. The cookie is `Secure` when the request is HTTPS.

The account UI does not gate local workflow creation, execution, local agent work, local JSON persistence, or local files. Cloud account pages and Google Drive operations require a verified email account. Email verification is controlled by Supabase Auth settings.

In Supabase Dashboard:

1. Enable the **Email** provider for password sign-in.
2. Set the project Site URL to the actual browser origin, such as `http://localhost:3456` for this Compose app, and allow the FlowPack login and reset destinations under Auth URL Configuration.
3. Choose whether new email accounts require verification. If enabled, configure the confirmation email to return to FlowPack with `token_hash` and `type=signup` so the backend can verify the link without exposing a session token to the page.
4. Configure the recovery email to return to `/reset-password` with `token_hash` and `type=recovery`. The recovery redirect must be on the Supabase redirect allow-list.

Example custom email-template link destinations are `/login?verified=1&token_hash={{ .TokenHash }}&type=signup` for signup confirmation and `/reset-password?token_hash={{ .TokenHash }}&type=recovery` for recovery. Use the Supabase template variables and verify the generated links in the project’s email templates before testing.

The existing anonymous integration path remains available for legacy browser identities when anonymous sign-ins are enabled. Registered account sessions take precedence for Google operations. FlowPack never silently transfers an anonymous identity’s Google connection to a registered account. A legacy anonymous connection may need to be reconnected while signed in; its database row is not deleted by account sign-out. Anonymous sign-ins are not required for registered account use. If the public legacy anonymous path remains enabled, configure CAPTCHA before exposing it publicly.

`CONNECTOR_CREDENTIAL_ENCRYPTION_KEY` encrypts Google credentials and backend session cookies. Keep the existing key backend-only. Do not replace it while encrypted Google rows may exist; records encrypted with a different key cannot be decrypted by the new key.

## Apply the schema

Before applying this migration to a non-empty project, inspect its existing tables and policies for name conflicts. The migration creates tables and does not drop or reset data. Apply `supabase/migrations/001_initial_schema.sql` in the Supabase SQL Editor or through your normal reviewed migration workflow. Do not run it against production without reviewing the SQL first.

For a read-only final inspection of all ten tables, columns, constraints, RLS policies, indexes, triggers, functions, and role privileges, run [`SUPABASE_FINAL_VERIFICATION.sql`](SUPABASE_FINAL_VERIFICATION.sql) in the SQL Editor. It contains only catalog `SELECT` queries and does not rerun or modify migrations.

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

Google integration endpoints prefer the verified registered account cookie and fall back to the separate legacy integration cookie only when no account cookie is present. OAuth state and encrypted credentials use the verified user ID; request bodies cannot choose an owner. Local JSON-backed workflow and execution routes continue to work without Supabase Auth. The optional `/api/persistence/*` cloud persistence endpoints remain explicitly authenticated and are not the local workflow source of truth.

Use two registered test accounts in separate browser profiles. Confirm each profile sees only its own Google connection and that sign-out clears cookies without deleting saved Google connection rows. Automated tests use mocked Supabase/Auth/Google responses and do not prove hosted email delivery, live Google OAuth, or live RLS behavior.

## Local-first behavior and privacy

The existing `data/*.json` stores remain the app's local source of truth. New `/api/persistence/*` endpoints are explicit cloud operations and return an error if Supabase is unavailable; they do not silently fall back or claim a cloud write succeeded. This task does not add background synchronization or an outbox, so existing local records are not automatically copied to Supabase. A later synchronization feature must use stable IDs, idempotent upserts, and a recoverable local outbox.

Only metadata and bounded summaries should be passed to repositories. Repository validation rejects sensitive content/credential fields and absolute `target_path` values. Never pass file bytes, full document contents, access tokens, service credentials, generated reports, or temporary file contents. `user_workspaces` stores an opaque identifier and permission metadata only; actual local file operations must still be independently checked by FlowPack's local sandbox guard.
