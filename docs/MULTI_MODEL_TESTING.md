# Multi-Model Testing

## Verification rule

Configured, reachable, and generation-verified are separate states. A health response or HTTP 200 without usable generated text does not verify a model.

## Repeatable commands

```powershell
npm run test:providers
node tests/providers/openrouter-live-verify.js --max-tokens=64
```

The OpenRouter verifier reports only safe metadata and sanitized errors. It never prints key values.

For the three configured Ollama models, use the existing `modelManager.testModel()` path with a minimal prompt and record `success`, provider, latency, response presence, and sanitized error category. Do not set `verified=true` from a connectivity-only result.

## Current environment result

At the Milestone 5 baseline:

| Model group | Result |
|---|---|
| Qwen3 8B | Actual generation blocked: Ollama connection unavailable |
| Qwen3 4B | Actual generation blocked: Ollama connection unavailable |
| Llama 3.2 3B | Actual generation blocked: Ollama connection unavailable |
| Nemotron Ultra | Actual generation blocked: `ENOTFOUND openrouter.ai` |
| Gemma 4 26B A4B | Actual generation blocked: `ENOTFOUND openrouter.ai` |
| Nemotron Lightning | Actual generation blocked: `ENOTFOUND openrouter.ai` |
| Gemini `gemini-3.5-flash-lite` | Previously verified separately with generated text |

The Hybrid Model Router correctly filters to enabled, configured, generation-verified, non-cooled-down models and preserves local-only constraints. No unavailable model is claimed as usable by this report.

