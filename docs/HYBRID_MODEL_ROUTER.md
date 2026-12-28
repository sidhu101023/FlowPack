# Hybrid Model Router

FlowPack's router is a reusable selection layer over the existing `modelManager`; it does not call providers directly or execute filesystem operations. It classifies a request, applies task preferences, filters to enabled and generation-verified models, honors local-only constraints and cooldowns, and records a routing decision. Provider calls and validation remain in the existing manager, while file changes remain behind the Agent Tool Registry, permission engine, approvals, execution engine, snapshots, and audit ledger.

## Configuration

Model capability metadata lives in `config/models.json` (use `config/models.example.json` as a template). A model is eligible only after a successful generation test and with `verified: true`. Unknown capability, context, latency, and cost values should remain unknown rather than guessed. `ROUTER_COOLDOWN_MS` controls fallback cooldowns.

## API

- `GET /api/router/status` — safe model, health, preference, and recent decision state.
- `GET /api/router/models` — safe model metadata; credentials are omitted.
- `GET /api/router/config` — task preferences.
- `POST /api/router/test` — route and execute a test request through bounded fallback.
- `POST /api/router/health/refresh` — explicitly refresh generation health.

The public model endpoints under `/api/models` continue to use the existing manager and provider implementations.

## Testing

Unit tests should mock `modelManager.generate` and configure verified models to cover preference selection, local-only filtering, cooldowns, disabled/unverified exclusion, bounded fallback, and no-eligible-model behavior. Live provider tests remain opt-in (`npm run test:providers:live`) to avoid cloud usage.

Future models need only a registry entry, provider implementation if new, capability metadata, and a successful generation verification; routing code does not need a new agent.
