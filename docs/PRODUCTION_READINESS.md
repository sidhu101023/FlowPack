# Production Readiness

## Preserved controls

FlowPack retains backend permission validation, protected paths, Tool Registry schemas, high-risk approval gates, mutation locks, pre-mutation snapshots, final filesystem verification, recovery review, and append-only audit logging.

Secrets are read from environment variables and are not intended for browser delivery, JSON model configuration, audit records, or user-facing errors.

## Current readiness assessment

| Area | Status |
|---|---|
| Local filesystem safety controls | Implemented; regression baseline has existing failures requiring investigation |
| Gemini integration | Previously generated text successfully |
| Ollama production connectivity | Blocked in current environment |
| OpenRouter production connectivity | Blocked by DNS/network resolution in current environment |
| External productivity integrations | Not implemented/awaiting credentials and connector work |
| Deployment documentation | Added in this milestone |
| Browser-level final verification | Environment-dependent and not claimed here |

## Release gate

Do not call the application production-ready until the baseline regression failures are resolved, deployment-environment model inference is verified, required integrations are authenticated and tested, and a browser-level smoke test confirms launch, monitoring, approval, Keep/Undo, recovery review, and Audit History behavior.

