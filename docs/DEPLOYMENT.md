# FlowPack Deployment

## Requirements

- Node.js compatible with the repository runtime.
- A writable `data/` directory for workflow, execution, snapshot, and audit persistence.
- A controlled workspace root for filesystem operations.
- Backend-only `.env` configuration.
- Network access only to explicitly configured model providers or approved connectors.

## Start

```powershell
npm ci --omit=dev
$env:NODE_ENV = 'production'
$env:PORT = '3456'
npm start
```

The server listens on `HOST`/`PORT` when configured and exposes `GET /api/health`. Use a persistent service manager or container process; a short-lived shell can terminate the child server and produce misleading browser timeouts.

## Docker

The supplied `Dockerfile` runs `npm start` with `NODE_ENV=production`. Mount `data/`, `sandbox_demo/`, and the configured workspace as persistent volumes. Keep `.env` outside the image and never bake credentials into the image or frontend bundle.

## Persistence and backup

Back up `data/` while FlowPack is stopped or while using a filesystem-consistent snapshot. Preserve `data/audit_ledger.jsonl` and its integrity chain. Back up execution snapshots with the ledger and execution state so recovery references remain valid.

## Production checklist

- Set a real `GEMINI_API_KEY` or verified provider credentials only in the backend environment.
- Review `WORKSPACE_ROOT` and protected-resource configuration.
- Keep deterministic test mode disabled.
- Keep approval gates enabled.
- Restrict network exposure and do not expose Ollama directly to the public internet.
- Verify writable persistence and backup recovery before accepting user data.
- Run the regression and provider checks in the deployment environment.

