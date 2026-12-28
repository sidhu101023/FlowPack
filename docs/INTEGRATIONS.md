# FlowPack Integrations

## Current state

FlowPack currently provides a permission-gated local filesystem integration through the existing Tool Registry. Filesystem actions are validated by the Permission Engine, approval policy, path locks, snapshots, execution verification, and the audit ledger.

The repository does not currently contain a verified Google Drive, Gmail, Google Sheets, or Calendar connector. No external connector is claimed as connected.

## Configuration

Model provider credentials are backend-only environment variables. Never place them in frontend code, JSON configuration, logs, or audit details.

Google integration placeholders exist in `.env.example`, but live OAuth integration is disabled by default and requires a real OAuth client, redirect URI, state-signing key, and connector credential encryption key. These values must be supplied by the deployment operator; this milestone does not fabricate or print credentials.

## Required connector architecture

Any future connector must:

1. Validate request schemas at the API boundary.
2. Resolve credentials only on the backend.
3. Register actions in the existing Tool Registry.
4. Apply Permission Engine and approval checks before mutations or external writes.
5. Use execution snapshots where local state is affected.
6. Record sanitized intent, result, failure, and verification events in the audit ledger.
7. Apply timeouts and classify authentication, authorization, quota, provider, and network failures.

Until those conditions and live authentication/API tests pass, the connector must remain marked `BLOCKED` or `AWAITING CREDENTIALS`.

