# FlowPack Hybrid Model Architecture

**Audit date:** 2026-12-29. This report distinguishes configuration/source implementation from live connectivity. No current live model request was made.

## Executive finding

FlowPack has a genuine hybrid model subsystem: `src/models/hybridModelRouter.js` classifies task types, chooses eligible local Ollama or cloud OpenRouter models, tracks runtime health/cooldowns, and performs ordered fallback through `src/models/modelManager.js`. Provider implementations exist for Ollama and OpenRouter. The new agentic engine consumes this router through `src/agentic/modelAdapter.js`.

However, the current Express application does not import `src/agentic/engine.js`. The browser’s `/api/workflows/:id/agent-run` path dispatches to `src/agent.js`, whose `getClient()` chooses a single direct Gemini or Ollama client. `src/planner.js` also calls Gemini/Ollama directly. Therefore the hybrid router is not the universal router for FlowPack’s user-facing workflows. Gemini is not a provider in `config/models.json` or the hybrid router registry.

## What “hybrid” means here

The intended hybrid combines local Ollama inference (models hosted on configured HTTP endpoints) and cloud OpenRouter inference (model API requests authenticated with backend environment variables). The router has per-task preferred model assignments, local-only constraints, eligibility filters, and fallback. Gemini is a separate direct SDK integration used by the connected legacy agent and workflow planner.

Benefits include local-only routing options, multiple model candidates, and choosing different models for classification, summarization, or reasoning. Tradeoffs include heterogeneous provider behavior and more operational requirements. The code does not prove that local inference is private end-to-end under every deployment: prompts can be sent to cloud OpenRouter on the agentic path if a cloud candidate is eligible, and the connected Gemini/Ollama path is selected by `getAIProvider()` rather than by the hybrid task classifier.

## Architecture

```mermaid
flowchart LR
  Q[Task request] --> C[classifyTask and complexity]
  C --> E[Eligibility: enabled, configured, verified, capability, localOnly, cooldown]
  E --> P[Preferred model by task type]
  P --> F[Eligible ordered candidates]
  F --> M[modelManager.generate]
  M --> O[OllamaProvider]
  M --> R[OpenRouterProvider]
  O --> L[(Local Ollama endpoint)]
  R --> X[(OpenRouter API)]
  O --> S[Normalized text, usage, latency, error]
  R --> S
  S -->|failure| F
  S -->|success| A[Model adapter decision]
  A --> E2[Agentic engine: plan, tools, execution]
  G[Separate GeminiClient] --> U[Connected src/agent.js workflow agent]
  G --> W[Legacy src/planner.js]
```

```mermaid
flowchart TD
  A[Request with taskType/prompt] --> B{Explicit recognized taskType?}
  B -- no --> C[Keyword classify text]
  B -- yes --> D[Keep taskType]
  C --> E{Complexity supplied?}
  D --> E
  E -- no --> F[Planning/reasoning defaults high; multi-action words medium; else low]
  E -- yes --> G[Use LOW/MEDIUM/HIGH]
  F --> H[Filter model candidates]
  G --> H
  H --> I{Local-only?}
  I -- yes --> J[Ollama only]
  I -- no --> K[Local and cloud eligible]
  J --> L[Prefer task mapping if eligible, otherwise first priority candidate]
  K --> L
  L --> M{Candidate exists?}
  M -- no --> N[NO_MODEL_AVAILABLE]
  M -- yes --> O[Attempt candidates in priority order up to maxAttempts]
```

```mermaid
flowchart TD
  A[Chosen candidate list] --> B[Generate candidate 1]
  B --> C{Success with usable response?}
  C -- yes --> D[Return response and routing metadata]
  C -- no --> E[Record provider error and failure count]
  E --> F{Rate limit or auth failure?}
  F -- yes --> G[Set runtime cooldown]
  F -- no --> H[No cooldown]
  G --> I{More candidates within maxAttempts?}
  H --> I
  I -- yes --> J[Try next eligible candidate]
  J --> C
  I -- no --> K[Return failure; no fabricated response]
```

```mermaid
sequenceDiagram
  participant U as User/API
  participant E as agentic engine
  participant A as modelAdapter
  participant H as hybridModelRouter
  participant MM as modelManager
  participant P as Ollama/OpenRouter provider
  participant T as ToolRegistry + guarded tools
  U->>E: instruction and approved path scope
  E->>A: request understanding / dynamic plan prompt
  A->>H: classify and route task
  H-->>A: preferred verified candidate and alternatives
  A->>H: executeWithFallback
  H->>MM: generate(candidate, prompt)
  MM->>P: provider request
  P-->>MM: response or classified error
  alt provider failure
    H->>MM: next candidate, if eligible and within limit
  end
  MM-->>A: normalized result and routing metadata
  A-->>E: structured model response
  E->>E: validate request/plan; require clarification if needed
  E->>T: selected registered tool with permission context
  T-->>E: checked result and verification evidence
  E->>A: replan prompt after failure when allowed
  E-->>U: persisted execution summary/events
```

## Router and provider implementation

| Concern | Source implementation | Finding |
|---|---|---|
| Model configuration | `config/models.json`; `src/models/modelRegistry.js` (`readConfiguration`, `checkModelConfiguration`, `publicModel`) | Six configured entries. The JSON has concrete Ollama endpoint URLs and model names, plus OpenRouter model IDs and environment-variable names. This is configuration, not a successful connection. Reports must not expose those endpoint details as credentials; this report names model assignments only. |
| Task classification | `src/models/hybridModelRouter.js` (`classifyTask`) | Explicit types are preferred; otherwise keyword rules infer types. This is a heuristic classifier, not learned intent detection. Complexity is supplied or inferred from a small rule set. |
| Preference/selection | `preferences`, `getEligibleModels`, `getRoutingDecision` | Preferred model by task type; then first eligible model from registry priority sorting. Eligibility requires enabled, verified/runtime-generation-verified, valid config, task support, no active cooldown, and Ollama when `localOnly` is true. |
| Inference | `src/models/modelManager.js` (`generate`, `testModel`, `testAllModels`) | Validates prompts/configuration, invokes provider, records latency/usage and runtime status, and sanitizes errors. `testModel` first checks availability then generates test text. |
| Fallback | `executeWithFallback` | Attempts up to `maxAttempts` eligible candidates sequentially. Rate-limit/auth errors receive cooldown. No synthetic response is substituted. |
| Health | `refreshModelHealth`, provider `checkAvailability` | Ollama can check server/model list; OpenRouter’s `checkAvailability` currently reports configured/unknown and does not make a network health request. Generation success is the stronger verification signal. Health is in-memory runtime state. |
| Agent integration | `src/agentic/modelAdapter.js`; `src/agentic/engine.js` | Router-backed, and records decisions in task/audit state. Not imported by `server.js`; no current UI route proven to invoke it. |
| Direct agent integration | `src/agent.js` (`getClient`, `continueAgent`) | Chooses GeminiClient or OllamaClient using `getAIProvider()`. This bypasses hybrid task classification, eligibility, and fallback. |
| Legacy planner | `src/planner.js` | Chooses Gemini if configured, otherwise Ollama if configured, otherwise deterministic planner (unless offline explicitly selected). Direct calls; no hybrid router. |
| UI/model routes | `server.js`, `src/routes/modelRoutes.js` | Model status/test APIs are distinct from automatic routing. They do not establish that the workflow execution path uses the router. |

### Configured model audit

| Task assignment / configured model | Provider and deployment | Implementation and connection status | Router/Agent/Planner path | Tests and limitations |
|---|---|---|---|---|
| Classification: Qwen3 4B (`local-qwen3-4b`) | Ollama, local-hosted endpoint configured | `config/models.json`; `OllamaProvider` uses `/api/chat`, checks `/api/tags` and model availability. Current network/inference unverified. | Router preference for intent/file classification and tool selection. Connected `src/agent.js` can select generic Ollama, not this per-task ID through the hybrid router. | `tests/providers/provider-unit.js` mocks HTTP. Existing `docs/MULTI_MODEL_TESTING.md` historically recorded Ollama unavailable; not rechecked now. |
| Local reasoning: Qwen3 8B (`local-qwen3-8b`) | Ollama, local-hosted endpoint configured | Same provider implementation; no current live check. | Router preference for local reasoning, structured output, document analysis, code analysis and reports. Not connected to current UI router path. | Mocked provider tests; no current inference verification. |
| Lightweight summaries: Llama 3.2 3B (`local-llama-3.2-3b`) | Ollama, local-hosted endpoint configured | Same Ollama implementation; no current live check. | Router preference for summarization only. Direct agent does not route by summary task. | Mocked provider tests; no current inference verification. |
| Cloud reasoning: Nemotron Lightning (`cloud-nemotron-lightning`) | OpenRouter cloud model | `OpenRouterProvider` sends chat-completions requests using its model-specific environment key. Current authentication/inference unverified. | Router preference for complex reasoning and agentic planning, if configuration valid and model verified. Not connected to UI agent. | Mocked request/error/key tests; no current live request. Existing docs recorded historical network failure. |
| Additional configured: Nemotron Ultra (`cloud-nemotron-ultra`) | OpenRouter cloud | Same provider. Current status unverified. | Eligible fallback according to registry/capability/priority; no task preference mapping. | Mocked provider coverage applies to provider behavior, not this model's live access. |
| Additional configured: Gemma 4 26B A4B (`cloud-gemma-26b`) | OpenRouter cloud | Same provider. Current status unverified. | Eligible fallback where capabilities permit; no task preference mapping. | Mocked provider coverage only; live access unverified. |

All six have configuration entries marked enabled, but `modelRegistry` sets `verified` only from an explicit `verified: true` property (none is present in the inspected config). Runtime generation may set `generationVerified`, enabling candidates in that running process. Thus a freshly started process does not treat config alone as proof of inference. Exact current credentials and secret values were not read or included.

### Gemini separately

`src/geminiClient.js` uses `@google/genai`, reads backend `GEMINI_API_KEY`/`GEMINI_MODEL`, has a 45-second default timeout and retry handling for selected transient failures, and exposes function-call content plus `aiRequestJson`. `src/agent.js` uses it in the connected workflow agent when `getAIProvider()` chooses Gemini; `src/planner.js` can use it for JSON file mappings. It is not in the hybrid registry and is not a hybrid fallback candidate. `tests/integration-gemini.js` and `tests/integration/gemini-smoke.js` are live integration scripts, but no such script was run for this audit. Prior pass statements in `FEATURE_STATUS.md`/`docs/SECURITY_AUDIT_PHASE4.md` are historical repository documentation, not a fresh 2026-12-29 verification.

## Model request lifecycle (actual architectures)

### Router-backed engine (implemented but not wired to the server)

`runAgenticTask` calls `understandRequest`, `inspectEnvironment`, and `generateDynamicPlan`; model prompts go through `createModelAdapter`, which calls `getRoutingDecision` and `executeWithFallback`. The engine validates a structured plan, chooses a registered tool, checks grants/risk/approval, executes, observes actual results, verifies final outcome, and can request replanning (`src/agentic/engine.js` 433 onward; `dynamicPlanner.js`; `observationEngine.js`).

### Current UI workflow route

User request -> `/api/workflows/:id/agent-run` -> `startWorkflowAgentTask` -> context scan/review -> Gemini or Ollama selected by `getAIProvider()` -> function calls through `src/agentTools.js` and sandbox grants -> result/event persistence -> Keep/Undo. There is no hybrid task-type classification or router fallback on this path. The `src/planner.js` route similarly calls an individual provider.

## Tool calling and response handling

Hybrid model providers return normalized text and metadata, not a unified multi-provider tool-call contract. `src/agentic/dynamicPlanner.js` asks for structured JSON plans, then `actionSchema.js` validates them and `toolSelector.js` maps approved action types to registered tool names. The registry validates Zod schemas, requires a backend permission callback, enforces approval and caps timeout/result size (`src/toolRegistry.js`). Gemini’s direct function calling is a separate mechanism in `src/agent.js` using `TOOL_DECLARATIONS` from `src/agentSchemas.js`.

## Architecture evaluation

### Strengths

- Providers are separated from model registry/manager and router.
- Configured, connected, and generation-verified are distinguished; secrets are excluded from public model objects.
- Routing supports task preferences, local-only, capability filters, cooldowns and bounded fallback.
- Provider errors and OpenRouter response metadata are sanitized; unit tests exercise HTTP/error behavior.
- The agentic engine records routing decisions and uses schema-validated registered tools rather than model-provided arbitrary commands.

### Gaps and risks

- **Split execution architecture:** the hybrid router is not the router for the current UI path. Users may believe all tasks are hybrid-routed when the route actually selects one Gemini/Ollama client.
- **No Gemini in registry:** Gemini authentication, model health, fallback and task routing are separately maintained.
- **Heuristic classification:** keyword matching may misclassify natural-language tasks; complexity labels do not drive a robust measured cost/quality strategy.
- **Verification state is process-local:** runtime health, cooldown and generation verification reset after restart; no durable provider health history.
- **Health asymmetry:** OpenRouter availability check is configuration-only; an actual generation is required to establish usable inference.
- **Fallback reporting weakness:** `executeWithFallback` returns `attemptedModelIds` as the whole candidate slice on success rather than only candidates actually attempted, which can make observability inaccurate. `getRouterStatus().decisions` is declared but the shown routing path does not append decisions to the module-level array; adapter-local decisions do exist.
- **No automated live provider evidence here:** current credentials, network, quota, rate limits, and model availability remain unverified.
- **Operational exposure:** cloud routing sends prompt text to a third-party provider when chosen; data classification, user-visible provider disclosure, retention choices, and explicit policy are not centralized across the direct and hybrid paths.
- **Scaling:** sequential fallback adds latency; router state/metrics are in-process; there is no distributed queue, circuit-breaker persistence, per-tenant quota, or provider latency dashboard evidenced.

### Recommended improvements (no code changed)

1. Choose one supported orchestration path; route UI work through the hybrid-backed engine or explicitly retain a separate Gemini workflow mode with accurately labeled guarantees.
2. Add Gemini as a provider only if it should participate in shared routing; standardize provider generation, tool/structured-output contracts, error classification, and health behavior.
3. Record actual attempted candidates and per-attempt latency/status in durable, secret-free execution telemetry.
4. Add deterministic classifier tests for ambiguity and prompt injection, and expose the chosen provider and cloud/local destination before sensitive work.
5. Run current live tests in a controlled environment with safe prompts, and record results by model, date, endpoint reachability, inference success, and sanitized error category.

## Verification performed for this report

- `node tests/providers/provider-unit.js` — passed; test uses injected mock HTTP for Ollama/OpenRouter and does not prove live provider connectivity.
- `node scripts/check-text-encoding.js` — passed across 102 source/documentation files.
- No Gemini, Ollama, OpenRouter, router live generation, or full application execution was run.
