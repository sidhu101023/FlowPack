# Local security configuration

## Protected resources

FlowPack always enforces its built-in protections for application internals, `.git`, dependency and trash directories, environment secrets, credential files, private keys, and the protected outside sandbox. User rules can add protection but cannot remove these baseline rules.

Local users can inspect and update extra rules through:

```http
GET /api/security/protected-resources
PUT /api/security/protected-resources
Content-Type: application/json
```

The PUT body is a complete replacement for the additional rules:

```json
{
  "directories": ["private", "workspace/customer-data"],
  "files": ["exports/locked.csv"],
  "extensions": [".vault"],
  "filenamePatterns": ["payroll-*.xlsx"],
  "sensitivePatterns": ["secret-*"]
}
```

Directory and file rules are relative to the FlowPack sandbox or configured user workspace. Patterns apply to a filename only. Patterns support `*` and `?`; regex syntax, traversal, absolute paths, duplicate values, and unknown fields are rejected. The full configuration is validated before it is persisted to `data/protected_resources.json` and activated. Updates are recorded in the local audit ledger. Existing in-memory executions use the current policy on their next backend permission check.

The endpoint is part of the local app, which binds to `127.0.0.1`. Cloud persistence remains a separate API surface and requires a verified Supabase bearer token. A future remote multi-user deployment must not expose the local filesystem API or this local configuration endpoint as cloud controls.

## Audit recovery

Local audit writes are synchronous, flushed to disk, append-only through application APIs, and hash chained for new records. Mutation intents carry operation IDs. If a completion append fails, the operation result records an uncertain audit outcome and preserves the durable intent. Reconcile outstanding intents with:

```http
POST /api/security/audit/reconcile
```

Reconciliation is idempotent. When metadata cannot establish whether a mutation completed, it records `unresolved` instead of guessing. Review the related file and snapshot before taking recovery action.
