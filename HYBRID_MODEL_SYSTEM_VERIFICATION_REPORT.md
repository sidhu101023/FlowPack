# FlowPack Hybrid Model System — Comprehensive Verification Report

**Audit date:** 2026-12-29  
**Project root:** `C:\Users\Prerana\OneDrive\Documents\temp\flowpack\flowpack`  
**Audit mode:** Independent read-only code inspection, offline regression suites, controlled failure simulations, and live provider execution (no source code, `.env`, or `config/models.json` changes made).  
**Overall verdict:** **`NOT COMPLETE`**

---

## 1. Executive Summary

FlowPack's Hybrid Model System has a sound overall architecture with strong security boundaries, deterministic document extraction, strict capability hard-filtering, and a clean 5-model registry containing zero deprecated models (`GLM 5.3` and `Nemotron Ultra` are excluded). All 10 existing automated verification suites pass, all 5 document formats (`.pdf`, `.docx`, `.pptx`, `.txt`, `.xlsx`) parse deterministically, and live OpenRouter cloud execution succeeded on both cloud models (with `Nemotron 3.5 Lightning` passing text, JSON, and tool calling in ~1 s, and `Gemma 4 31B` passing text generation via Google AI Studio BYOK with intermittent `503` instability).

However, the system **cannot be marked COMPLETE** because:
1. **All 3 local Ollama servers (`10.29.21.170`, `10.68.138.42`, `10.104.238.144`) are currently unreachable (`BLOCKED`)** — zero live local inference could be executed.
2. **`Gemma 4 31B` structured JSON live test returned HTTP `503` (`BLOCKED`/`PARTIAL`)** due to upstream Google AI Studio demand spikes (`50 s` latency on its passing text request).
3. **11 confirmed implementation/configuration defects** were found in `hybridModelRouter.js`, `hybridRouterClient.js`, `ollamaClient.js`, `ollamaProvider.js`, `server.js`, and `config/models.json` (detailed in Section 16).

---

## 2. Architecture Inspection

| Component | File | Role | Audit Notes |
|---|---|---|---|
| Model config | `config/models.json`, `config/models.example.json` | Defines the 5 approved models | Both files match and contain exactly 5 approved models. |
| Model registry | `src/models/modelRegistry.js` | Loads config, resolves keys/URLs, tracks runtime status | Preserves `resourceTier`, `fallbackEligible`, `capabilities`, `supportedTaskTypes`; scrubs `apiKey`/`baseUrl`/`apiKeyEnv` in `publicModel()`. |
| Model manager | `src/models/modelManager.js` | Dispatches generation, availability checks, error normalization | Redacts `Bearer` tokens; maps provider errors cleanly. |
| Hybrid router | `src/models/hybridModelRouter.js` | Task classification, eligibility filtering, selection, fallback, cooldowns | Multiple confirmed defects (see Section 16). |
| Router client adapter | `src/models/hybridRouterClient.js` | Adapts Google-style `contents`/`tools` to router | Defaults `expectedOutputFormat: 'json'` without requiring `structured_output`; `aiRequestJson()` does not fall back on invalid JSON. |
| OpenRouter provider | `src/providers/openRouterProvider.js` | Live HTTP integration for OpenRouter models | Strong redaction, `finish_reason` and empty-content validation, reasoning passthrough, per-model API key isolation. |
| Ollama provider & client | `src/providers/ollamaProvider.js`, `src/ollamaClient.js` | Local Ollama HTTP integration | `OllamaClient.generate()` strips error `code`/`status`; `OllamaProvider.generate()` discards token usage fields. |
| HTTP routes | `src/routes/modelRoutes.js`, `src/routes/routerRoutes.js`, `server.js` | REST endpoints | `modelRoutes` is mounted at `/api/models`; **`routerRoutes.js` is NOT mounted in `server.js`**. |
| Planner & agentic engine | `src/planner.js`, `src/agentic/engine.js`, `src/agentic/modelAdapter.js`, `src/agentic/dynamicPlanner.js`, `src/agentic/requestUnderstanding.js` | Orchestrates understanding, planning, validation, execution, replanning | Strong separation between model output and guarded tool execution; Zod validation on tool arguments and plan schemas. |
| Document processing | `src/agentTools.js`, `src/context/documentAnalyzer.js`, `src/context/fileClassifier.js` | Deterministic extraction and classification | Extracts `.pdf`, `.docx`, `.pptx`, `.xlsx`, `.xlsm`, `.txt`, `.md`, `.csv`, `.json`, `.log`, `.py`, `.c`, `.h` locally without sending raw binaries to LLMs. |

**Status:** `PARTIAL`

---

## 3. Model Registry Verification

Verified via direct `JSON.parse`, `modelRegistry.getAllModels()`, and repo-wide search for `nemotron-ultra` / `glm-5.3`.

| # | Internal ID | Display Name | Provider | Model ID | Resource Tier | Latency Tier | Fallback Eligible | Key Env | Deprecated Check | Status |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `local-qwen3-8b` | Qwen3 8B | `ollama` | `qwen3:8b` | `3` | `medium` | `true` | N/A | Clean | **PASS** |
| 2 | `local-qwen3-4b` | Qwen3 4B | `ollama` | `qwen3:4b` | `2` | `fast` | `true` | N/A | Clean | **PASS** |
| 3 | `local-llama-3.2-3b` | Llama 3.2 3B | `ollama` | `llama3.2:latest` | `1` | `fast` | `true` | N/A | Clean | **PASS** |
| 4 | `cloud-gemma-26b` | Google Gemma 4 31B | `openrouter` | `google/gemma-4-31b-it:free` | `5` | `slow` | `true` | `OPENROUTER_API_KEY_GEMMA` | Clean | **PASS** |
| 5 | `cloud-nemotron-lightning` | NVIDIA Nemotron 3.5 Lightning | `openrouter` | `nvidia/nemotron-3.5-lightning:free` | `4` | `fast` | `true` | `OPENROUTER_API_KEY_NEMOTRON_LIGHTNING` | Clean | **PASS** |

- **Exact model count:** `5` in both `config/models.json` and `config/models.example.json`.
- **Excluded models:** Zero occurrences of `nemotron-ultra` or `glm-5.3` in `config/*.json`, `src/**/*.js`, or `tests/**/*.js`.
- **Key isolation:** Each cloud model uses its own distinct `OPENROUTER_API_KEY_*` env variable (no values printed).
- **Minor config weakness:** `costTier` is `'unknown'` for all 5 models in `config/models.json` (defaults in `modelRegistry.js` line 43).
- **Note:** `fallbackEligible` is preserved by `modelRegistry.js` (line 44), but **not checked** by `hybridModelRouter.js` (line 15).

**Status:** `PASS` (registry composition & metadata preservation); `PARTIAL` (router enforcement of `fallbackEligible` & missing `costTier`).

---

## 4. Model Capability Verification

Distinguishing **Configured** (declared in `config/models.json`), **Verified Live** (proven via real HTTP inference in this audit), and **Unverified** (blocked by unreachable server or upstream `503`).

| Model | Configured `capabilities` | Configured `supportedTaskTypes` | Verified Live in This Audit | Unverified / Blocked |
|---|---|---|---|---|
| `local-qwen3-8b` | `instruction_understanding`, `agentic_planning`, `document_analysis`, `complex_reasoning`, `structured_output`, `tool_calling`, `report_generation` | `LOCAL_REASONING`, `STRUCTURED_OUTPUT`, `DOCUMENT_ANALYSIS`, `AGENTIC_PLANNING`, `COMPLEX_REASONING`, `REPORT_GENERATION`, `CODE_ANALYSIS`, `SUMMARIZATION` | None (mocked only) | **All** (`BLOCKED` — `10.29.21.170:11434` timeout 8 s) |
| `local-qwen3-4b` | `instruction_understanding`, `file_classification`, `document_analysis`, `structured_output`, `tool_selection`, `tool_calling`, `report_generation` | `INTENT_CLASSIFICATION`, `FILE_CLASSIFICATION`, `DOCUMENT_ANALYSIS`, `STRUCTURED_OUTPUT`, `TOOL_SELECTION`, `SUMMARIZATION`, `REPORT_GENERATION`, `LOCAL_REASONING` | None (mocked only) | **All** (`BLOCKED` — `10.68.138.42:11434` timeout 8 s) |
| `local-llama-3.2-3b` | `instruction_understanding`, `file_classification`, `structured_output`, `report_generation` | `INTENT_CLASSIFICATION`, `FILE_CLASSIFICATION`, `SUMMARIZATION` | None (mocked only) | **All** (`BLOCKED` — `10.104.238.144:11434` timeout 8 s) |
| `cloud-gemma-26b` (`google/gemma-4-31b-it:free`) | `instruction_understanding`, `document_analysis`, `complex_reasoning`, `structured_output`, `report_generation` | `COMPLEX_REASONING`, `DOCUMENT_ANALYSIS`, `REPORT_GENERATION`, `AGENTIC_PLANNING` | `instruction_understanding` / text gen (`OK`, HTTP `200`, `is_byok: true`) | `structured_output` (`BLOCKED` — HTTP `503` spike); `document_analysis`, `complex_reasoning`, `report_generation` |
| `cloud-nemotron-lightning` (`nvidia/nemotron-3.5-lightning:free`) | `instruction_understanding`, `complex_reasoning`, `structured_output`, `tool_calling`, `report_generation` | `COMPLEX_REASONING`, `AGENTIC_PLANNING`, `STRUCTURED_OUTPUT`, `REPORT_GENERATION` | `instruction_understanding` / text gen (`OK`), `structured_output` (valid JSON), `tool_calling` (`list_files`) | `complex_reasoning`, `report_generation` |

**Hard eligibility filtering:**
- Verified: `getEligibleModels()` filters strictly with `t.requiredCapabilities.every(cap => m.capabilities.includes(cap))`.
- Test: `requiredCapabilities: ['tool_calling', 'complex_reasoning']` returned `['local-qwen3-8b', 'cloud-nemotron-lightning']`, correctly excluding `local-llama-3.2-3b`, `local-qwen3-4b`, and `cloud-gemma-26b`.
- **Metadata inconsistency found:** Both `cloud-gemma-26b` and `cloud-nemotron-lightning` list `AGENTIC_PLANNING` in `supportedTaskTypes` yet **omit `agentic_planning` from `capabilities`** (so requiring `['agentic_planning']` excludes both cloud models). Conversely, `local-llama-3.2-3b` lists `structured_output` and `report_generation` in `capabilities` yet **omits `STRUCTURED_OUTPUT` and `REPORT_GENERATION` from `supportedTaskTypes`**.

**Status:** `PARTIAL` (hard filter logic `PASS`; cloud Nemotron live `PASS`; Gemma JSON & all local models `BLOCKED`; metadata drift confirmed).

---

## 5. Intelligent Routing Verification

Tested via `scratch/routing-fallback-audit.js` against `src/models/hybridModelRouter.js` with in-memory dummy OpenRouter keys.

| Scenario | Classified As | `getRoutingDecision()` | `executeWithFallback()` 1st Candidate | Eligible Order (by `resourceTier`) | Status |
|---|---|---|---|---|---|
| Simple text summarization | `SUMMARIZATION` (`LOW`) | `local-llama-3.2-3b` | `local-llama-3.2-3b` | `llama-3.2-3b`, `qwen3-4b`, `qwen3-8b` | **PASS** |
| Lightweight classification | `INTENT_CLASSIFICATION` (`LOW`) | **`local-qwen3-4b`** | **`local-llama-3.2-3b`** | `llama-3.2-3b`, `qwen3-4b` | **FAIL** (decision vs execution mismatch) |
| Lightweight tool-enabled task | `TOOL_SELECTION` (`LOW`) | `local-qwen3-4b` | `local-qwen3-4b` | `local-qwen3-4b` | **PASS** |
| Complex reasoning | `COMPLEX_REASONING` (`HIGH`) | `local-qwen3-8b` | `local-qwen3-8b` | `qwen3-8b`, `nemotron-lightning`, `gemma-26b` | **PASS** |
| Multi-step planning (`agentic_planning`) | `AGENTIC_PLANNING` (`HIGH`) | `local-qwen3-8b` | `local-qwen3-8b` | `local-qwen3-8b` | **PASS** (cloud excluded due to metadata drift) |
| Difficult document analysis | `DOCUMENT_ANALYSIS` (`HIGH`) | `local-qwen3-8b` | `local-qwen3-8b` | `qwen3-8b`, `gemma-26b` | **PASS** (falls back to stronger eligible model) |
| Complex task beyond local capability | `COMPLEX_REASONING` (`HIGH`) | `local-qwen3-8b` | `local-qwen3-8b` | `qwen3-8b`, `nemotron-lightning`, `gemma-26b` | **PARTIAL** (escalates only if local fails, not proactively on `complexity === 'HIGH'`) |
| Local-only request | `COMPLEX_REASONING` (`HIGH`) | `local-qwen3-8b` | `local-qwen3-8b` | `local-qwen3-8b` | **PASS** |
| `"Generate a report summarizing findings."` | **`SUMMARIZATION`** (`LOW`) | `local-llama-3.2-3b` | `local-llama-3.2-3b` | `llama-3.2-3b`, `qwen3-4b`, `qwen3-8b` | **FAIL** (`classifyTask()` lacks `REPORT_GENERATION` regex; matched `summar` first) |
| Tool calling + complex reasoning | `COMPLEX_REASONING` (`HIGH`) | `local-qwen3-8b` | `local-qwen3-8b` | `qwen3-8b`, `nemotron-lightning` | **PASS** |

**Key findings:**
- `getRoutingDecision()` prefers `preferences[taskType]`, while `executeWithFallback()` iterates `getEligibleModels()` sorted solely by `resourceTier` — causing **actual execution to diverge from the reported decision** for `INTENT_CLASSIFICATION` (`local-qwen3-4b` vs `local-llama-3.2-3b`) and `LOCAL_REASONING` (`local-qwen3-8b` vs `local-qwen3-4b`).
- `classifyTask()` computes `cloudReasoningBeneficial: complexity === 'HIGH'`, but nothing in `hybridModelRouter.js` uses it.
- `router.decisions` is initialized as `[]` and **never written to** (`getRouterStatus().decisions.length === 0`).
- Routing explanations are returned on `getRoutingDecision().reason`, though they do not explain capability/resource-tier filtering details.

**Status:** `PARTIAL`

---

## 6. Live Local Model Execution (Ollama)

Tested on host network (`BypassSandbox: true`) via `scratch/live-local-audit.js` using `modelManager.providers.ollama.checkAvailability()` with an 8 s probe timeout.

| Model | Base URL | Model Name | Availability | Text Gen | JSON Gen | Probe Latency | Status |
|---|---|---|---|---|---|---|---|
| `local-qwen3-8b` | `http://10.29.21.170:11434` | `qwen3:8b` | `probe timeout 8s` | Not run | Not run | `8080 ms` | **BLOCKED** |
| `local-qwen3-4b` | `http://10.68.138.42:11434` | `qwen3:4b` | `probe timeout 8s` | Not run | Not run | `8013 ms` | **BLOCKED** |
| `local-llama-3.2-3b` | `http://10.104.238.144:11434` | `llama3.2:latest` | `probe timeout 8s` | Not run | Not run | `8005 ms` | **BLOCKED** |

- **Note:** All three LAN endpoints are unreachable from this host right now. Mocked Ollama tests pass in `tests/providers/provider-unit.js`, which does **not** count as live verification.
- **Confirmed provider defect:** `OllamaClient.generate()` throws a plain `new Error(...)` (line 317), stripping `OLLAMA_TIMEOUT` and HTTP `status`. `OllamaProvider.generate()` always returns `{ promptTokens: null, completionTokens: null, totalDuration: null }`.

**Status:** `BLOCKED`

---

## 7. Live Cloud Model Execution (OpenRouter)

Tested on host network (`BypassSandbox: true`) via `scratch/live-cloud-audit.js` calling FlowPack's real `modelManager.checkOpenRouterKey()` and `modelManager.generate()`. No API keys printed.

| Model | DNS & HTTPS | Auth (`/api/v1/key`) | Text Generation | Structured JSON | Tool Calling | Provider | `is_byok` | Cost | Status |
|---|---|---|---|---|---|---|---|---|---|
| `cloud-gemma-26b` (`google/gemma-4-31b-it:free`) | **PASS** | **PASS** (`200`, `1962 ms`, `is_free_tier: true`) | **PASS** (`200`, `50023 ms`, `finish_reason: "stop"`, `"OK"`, tokens `6/1/7`) | **FAIL/BLOCKED** (`503` `PROVIDER_UNAVAILABLE`, `32715 ms`) | N/A (not claimed) | `Google AI Studio` | `true` | `$0` | **PARTIAL** |
| `cloud-nemotron-lightning` (`nvidia/nemotron-3.5-lightning:free`) | **PASS** | **PASS** (`200`, `1338 ms`, `is_free_tier: true`) | **PASS** (`200`, `914 ms`, `finish_reason: "stop"`, `"OK"`, tokens `21/2/23`) | **PASS** (`200`, `1008 ms`, `finish_reason: "stop"`, valid JSON) | **PASS** (`200`, `972 ms`, `finish_reason: "tool_calls"`, `list_files({"path":"./sandbox_demo/input"})`) | `Nvidia` | `false` | `$0` | **PASS** |

- **Sandbox note:** Live OpenRouter calls require host network access outside the sandbox (sandbox blocks DNS with `ENOTFOUND`).

**Status:** `PARTIAL` (`cloud-nemotron-lightning`: `PASS`; `cloud-gemma-26b`: `PARTIAL` due to upstream `503` on JSON test and `~50 s` latency).

---

## 8. Automatic Fallback Verification

Controlled offline simulations executed with fresh module state per scenario (`scratch/isolated-fallback-audit.js`). Real providers were never intentionally overloaded.

| # | Scenario | Attempted Models | Result | Fallback | Error / Cooldown Evidence | Status |
|---|---|---|---|---|---|---|
| 1 | Preferred local unavailable (`SUMMARIZATION`, `localOnly`) | `local-llama-3.2-3b` → `local-qwen3-4b` | `success: true` | `true` | Clean local fallback | **PASS** |
| 2 | Local timeout (`LOCAL_REASONING`, `localOnly`) | `local-qwen3-4b` → `local-qwen3-8b` | `success: false` (`TIMEOUT`) | `true` | Correctly exhausted local models (started with `4b` instead of preferred `8b`) | **PARTIAL** |
| 3 | Local invalid output (`LOCAL_REASONING`, `localOnly`) | `local-qwen3-4b` → `local-qwen3-8b` | `success: true` | `true` | Fell back to `8b` | **PASS** |
| 4 | Cloud HTTP `429` (`Retry-After: 12`) | `local-qwen3-8b` → `cloud-nemotron-lightning` → `cloud-gemma-26b` | `success: true` | `true` | **`cooldownRemainingMs: 59998`** (expected `~12000`; **`Retry-After` ignored**) | **FAIL** (cooldown ignores `Retry-After`) |
| 5 | Cloud HTTP `503` | `local-qwen3-8b` → `cloud-nemotron-lightning` → `cloud-gemma-26b` | `success: true` | `true` | Fell back cleanly | **PASS** |
| 6 | Cloud auth failure (`401`) | `local-qwen3-8b` → `cloud-nemotron-lightning` → `cloud-gemma-26b` | `success: true` | `true` | **`cooldownRemainingMs: 59999`** (temporary 60 s cooldown instead of permanent invalid-key state; prior `generationVerified` not cleared) | **PARTIAL** |
| 7 | All local unavailable (cloud allowed) | `local-qwen3-8b` → `cloud-nemotron-lightning` | `success: true` | `true` | Clean escalation to cloud | **PASS** |
| 8 | All cloud unavailable (local allowed) | `local-qwen3-8b` | `success: true` | `false` | Handled locally without unnecessary cloud call | **PASS** |
| 9 | All eligible models unavailable | `local-qwen3-8b` → `cloud-nemotron-lightning` → `cloud-gemma-26b` | `success: false` | `true` | Returned `PROVIDER_UNAVAILABLE` after `maxAttempts: 3` | **PASS** |
| 10 | `decisions` logging | All 10 scenarios | `decisionsCount: 0` | — | `hybridModelRouter.decisions` is never populated | **FAIL** |

- Retry limits respected (`maxAttempts` default `3`).
- Capabilities remained enforced during fallback in all scenarios.
- Completed workflow operations are not repeated on model fallback (verified by `tests/hybrid-router-integration-verify.js` and `tests/execution-reliability-verify.js`).

**Status:** `PARTIAL`

---

## 9. Subtask-Level Orchestration

Tested routing for all 6 stages of `"Read these documents, understand their contents, identify important information, create a report, and save it."` via `scratch/isolated-fallback-audit.js`:

| Stage | Task Type | `getRoutingDecision()` | `executeWithFallback()` 1st Candidate | Eligible Models | Mismatch? |
|---|---|---|---|---|---|
| 1. Instruction understanding | `INTENT_CLASSIFICATION` | `local-qwen3-4b` | `local-llama-3.2-3b` | `llama-3.2-3b`, `qwen3-4b` | **YES** |
| 2. Document analysis | `DOCUMENT_ANALYSIS` | `local-qwen3-4b` | `local-qwen3-4b` | `qwen3-4b`, `qwen3-8b`, `gemma-26b` | No |
| 3. Information extraction | `STRUCTURED_OUTPUT` | `local-qwen3-4b` | `local-qwen3-4b` | `qwen3-4b`, `qwen3-8b`, `nemotron-lightning` | No |
| 4. Planning | `AGENTIC_PLANNING` | `local-qwen3-8b` | `local-qwen3-8b` | `qwen3-8b`, `nemotron-lightning`, `gemma-26b` | No |
| 5. Report generation | `REPORT_GENERATION` | `local-qwen3-4b` | `local-qwen3-4b` | `qwen3-4b`, `qwen3-8b`, `nemotron-lightning`, `gemma-26b` | No |
| 6. Final verification | `LOCAL_REASONING` | `local-qwen3-8b` | `local-qwen3-4b` | `qwen3-4b`, `qwen3-8b` | **YES** |

- Architecture supports per-subtask routing (`modelAdapter.invoke({ taskType })` is called separately per phase in `requestUnderstanding.js` and `dynamicPlanner.js`, and `HybridRouterClient` routes per request).
- **Status:** `PARTIAL` (per-stage routing works; preference-vs-execution mismatch affects stages 1 and 6).

---

## 10. Document Analysis

Tested live against real temporary fixtures inside `sandbox_demo` (cleaned up in `finally`) via `createAgentTools(task).read_document()`:

| Format | Fixture | Result | Evidence |
|---|---|---|---|
| `.txt` | `sample.txt` | **PASS** | Extracted `"Hello TXT document content."`, `{ lineCount: 1 }` |
| `.pdf` | `sample.pdf` | **PASS** | Extracted `"Hello PDF document content. -- 1 of 1 --"`, `{ pages: 1 }` via `pdf-parse` |
| `.docx` | `sample.docx` | **PASS** | Extracted `"Hello DOCX document content."`, `{ messages: 0 }` via `mammoth` |
| `.pptx` | `sample.pptx` | **PASS** | Extracted `"Slide 1: Hello PPTX slide one. Notes 1: Speaker note one."`, `{ slideCount: 1, notesCount: 1 }` via `jszip` |
| `.xlsx` | `sample.xlsx` | **PASS** | Extracted headers `Name \| Score`, rows `2`, sample row `Ajay \| 95` via `exceljs` |
| Corrupt `.pdf` | `corrupt.pdf` | **PASS** | Rejected cleanly: `"Invalid PDF structure."` |
| Unsupported `.exe` | `unsupported.exe` | **PASS** | Rejected cleanly: `"Unsupported document type: .exe."` |

- Also verified in `src/context/documentAnalyzer.js`: zero-byte files, `MAX_DOCUMENT_BYTES` size limits, `CONTENT_ANALYSIS_LIMIT` caps, disappeared/corrupted file handling, and deterministic extraction (raw binary files are parsed locally instead of sent to LLMs).
- Additional supported formats in `SUPPORTED_FORMATS`: `.xlsm`, `.md`, `.csv`, `.json`, `.log`, `.py`, `.c`, `.h`.

**Status:** `PASS`

---

## 11. Planner and Agent Integration

- `src/planner.js`: Routes via `HybridRouterClient` unless `PLANNER_MODE=offline` (explicit). Validates `mappings.length === files.length` and refuses silent offline substitution on invalid LLM output.
- `src/agentic/engine.js` & `src/agentic/dynamicPlanner.js`: Invokes `modelAdapter.invoke({ taskType: 'AGENTIC_PLANNING', complexity: 'HIGH' })`, validates generated plans through `validatePlan()` against registered tools, grants, and limits, and executes safe dynamic replanning on failures without looping.
- `src/agentic/requestUnderstanding.js`: Invokes `modelAdapter.invoke({ taskType: 'INTENT_CLASSIFICATION' })`, validates JSON via Zod `ModelUnderstandingSchema`, and retains deterministic extraction on invalid output.
- Verified end-to-end (with mocked providers) by `tests/hybrid-router-integration-verify.js`, `tests/agent-verify.js`, and `tests/agentic-verify.js`.

**Status:** `PASS` (mocked integration verified; live planner run with local Ollama `BLOCKED`).

---

## 12. Tool Execution Verification

- `src/toolRegistry.js` enforces:
  1. Registered tool lookup (`UNKNOWN_TOOL`).
  2. Strict Zod input schema validation (`INVALID_ARGUMENTS`) before execution.
  3. Mandatory backend `context.checkPermission()` callback (`PERMISSION_CHECK_REQUIRED`, `PERMISSION_DENIED`).
  4. Risk/approval gate (`approvalRequired`, `high`/`critical` risk requires `context.approved === true`).
  5. Per-tool timeout (`TOOL_TIMEOUT`) and 2 MB serializable result limit (`INVALID_TOOL_RESULT`, `TOOL_RESULT_TOO_LARGE`).
- Live cloud tool calling verified via `cloud-nemotron-lightning` returning structured `list_files({ path: "./sandbox_demo/input" })` with `finish_reason: "tool_calls"`.
- Verified end-to-end via `tests/agent-verify.js` and `tests/hybrid-router-integration-verify.js` (model cannot bypass `ToolRegistry`).

**Status:** `PASS`

---

## 13. Safety and Recovery Verification

Verified by `tests/verify.js`, `tests/security-verify.js`, `tests/execution-reliability-verify.js`, `tests/persistence-verify.js`, and `tests/agentic-verify.js`:
- Sandbox path containment & protected resource enforcement: **PASS** *(note: symlink/junction escape test was skipped by `security-verify.js` due to OS privilege restrictions in this environment)*.
- Explicit permissions, overwrite/delete approval bindings (action digest + file fingerprint + TTL): **PASS**.
- Snapshots, Keep/Undo, demo reset, audit ledger, and timeline records: **PASS**.
- Safe stopping and no unauthorized mutation when models fail or all models are unavailable: **PASS**.
- No security controls weakened or modified during this audit.

**Status:** `PASS` (with noted OS symlink test skip).

---

## 14. Performance and Resource Efficiency

| Metric | Observed Evidence |
|---|---|
| Model selection latency | `< 1 ms` (in-memory filter + sort) |
| `cloud-nemotron-lightning` live latency | Auth `1338 ms`, text `914 ms`, JSON `1008 ms`, tool call `972 ms` |
| `cloud-gemma-26b` live latency | Auth `1962 ms`, text **`50023 ms`**, JSON HTTP `503` after **`32715 ms`** |
| Local Ollama latency | `BLOCKED` (8 s connection timeout on all 3 LAN hosts) |
| Cloud token usage & cost | Nemotron text `21/2/23` (`$0`), Gemma text `6/1/7` (`$0`, `is_byok: true`) |
| Ollama token usage reporting | **Missing** — `OllamaProvider.generate()` returns `null` for all usage fields |
| Unnecessary cloud escalation | Prevented for `localOnly` and when local preferred model succeeds |
| Resource-tier ranking | Works on `resourceTier`, **but `executeWithFallback()` overrides `preferences` order** |
| `costTier` metadata | `'unknown'` for all 5 models |

**Status:** `PARTIAL`

---

## 15. Test Execution Results

All 10 existing suites ran and exited `0` (mocked/local where noted):

| Test Script | Result | Notes |
|---|---|---|
| `scripts/check-text-encoding.js` | **PASS** | 108 source & doc files clean |
| `tests/providers/provider-unit.js` | **PASS** | Mocked HTTP only |
| `tests/hybrid-router-integration-verify.js` | **PASS** | Mocked providers over real Express HTTP route; **masks** preference-vs-execution bug (asserts `local-qwen3-4b` for a `SUMMARIZATION` prompt) and does not assert cloud escalation |
| `tests/verify.js` | **PASS** | Full HTTP workflow, approval, undo, export |
| `tests/security-verify.js` | **PASS** | Symlink/junction escape skipped (OS environment limit) |
| `tests/agent-verify.js` | **PASS** | Mocked SDK/tool validation |
| `tests/context-verify.js` | **PASS** | Discovery, classification, validation |
| `tests/persistence-verify.js` | **PASS** | Mocked Supabase + local storage |
| `tests/agentic-verify.js` | **PASS** | All 20 scenarios |
| `tests/execution-reliability-verify.js` | **PASS** | Reliability & recovery |

**Missing test coverage identified:**
- No test asserts `getRoutingDecision().selectedModel.id === executeWithFallback()` first attempted model.
- No test verifies `Retry-After` cooldown duration parsing.
- No test verifies `fallbackEligible: false` exclusion.
- No test verifies `router.decisions` recording or `/api/router/*` HTTP endpoints.
- No test verifies `OllamaClient` preserving `OLLAMA_TIMEOUT` / status codes or token usage.
- No test verifies `classifyTask()` for `REPORT_GENERATION`, `DOCUMENT_ANALYSIS`, or `TOOL_SELECTION`.

**Status:** `PASS` (existing suites); `PARTIAL` (coverage gaps).

---

## 16. Bugs and Weaknesses

| ID | Severity | Location | Defect |
|---|---|---|---|
| B1 | **High** | `src/models/hybridModelRouter.js:18` | `executeWithFallback()` iterates `getEligibleModels()` sorted by `resourceTier`, ignoring `preferences[taskType]`. Reported `selectedModel` disagrees with actual first attempted model on `INTENT_CLASSIFICATION` and `LOCAL_REASONING`. |
| B2 | **High** | `src/models/hybridModelRouter.js:18` | `Retry-After` header (`details.retryAfter`) is ignored; `RATE_LIMITED` always uses hardcoded `cooldownMs = 60000`. |
| B3 | **High** | `src/models/hybridModelRouter.js:18` | `AUTHENTICATION_FAILED` receives only a temporary 60 s cooldown and leaves prior `generationVerified: true` / `availabilityStatus: 'available'` intact. |
| B4 | **Medium** | `src/models/hybridModelRouter.js:15` | `fallbackEligible` is preserved by `modelRegistry.js` but **never enforced** by `getEligibleModels()`. |
| B5 | **Medium** | `src/models/hybridModelRouter.js:7,18,21` | `decisions` array is never pushed to; `getRouterStatus().decisions` is always `[]`. |
| B6 | **Medium** | `src/models/hybridModelRouter.js:10` | `classifyTask()` has no regex rules for `REPORT_GENERATION`, `DOCUMENT_ANALYSIS`, or `TOOL_SELECTION` (e.g., `"Generate a report summarizing findings."` misclassifies as `SUMMARIZATION`). |
| B7 | **Medium** | `server.js` | `src/routes/routerRoutes.js` is never mounted (`/api/router/*` unreachable over HTTP). |
| B8 | **Medium** | `src/ollamaClient.js:317`, `src/providers/ollamaProvider.js:25` | `OllamaClient.generate()` drops `OLLAMA_TIMEOUT` / `status`; `OllamaProvider.generate()` drops `prompt_eval_count`, `eval_count`, `total_duration`. |
| B9 | **Medium** | `src/models/hybridRouterClient.js:58-59,97-106` | `run()` defaults `expectedOutputFormat: 'json'` without adding `structured_output` to `requiredCapabilities`; `aiRequestJson()` fails instead of falling back on invalid JSON. |
| B10 | **Low** | `config/models.json` | Metadata drift: both cloud models list `AGENTIC_PLANNING` in `supportedTaskTypes` without `agentic_planning` in `capabilities`; `local-llama-3.2-3b` lists `structured_output`/`report_generation` in `capabilities` without matching `supportedTaskTypes`; `costTier` is `'unknown'` for all 5 models. |
| B11 | **Low** | `tests/hybrid-router-integration-verify.js:104,115` | Test asserts the mismatched routing order (`local-qwen3-4b` for a summarization prompt) and does not verify cloud escalation. |
| E1 | **External** | Local Ollama LAN servers | `10.29.21.170:11434`, `10.68.138.42:11434`, `10.104.238.144:11434` all timed out (8 s) on the host network. |
| E2 | **External** | Google AI Studio (`google/gemma-4-31b-it:free`) | High latency (`50 s`) and intermittent HTTP `503` high-demand errors. |

---

## 17. Recommended Fixes (Minimal, Targeted — Not Yet Applied)

1. **`hybridModelRouter.js`**:
   - Put `preferences[t.taskType]` first in `executeWithFallback()` candidate ordering (matching `getRoutingDecision()`).
   - Parse `result.error?.details?.retryAfter` (seconds) when setting `cooldownUntil` on `RATE_LIMITED`.
   - On `AUTHENTICATION_FAILED`, set `availabilityStatus: 'authentication_failed'`, clear `generationVerified: false`, and use a longer/persistent invalid-key state rather than a 60 s cooldown.
   - Enforce `m.fallbackEligible !== false` for non-preferred fallback candidates.
   - Push every routing/execution decision into `decisions` (bounded to last 100 entries).
   - Add regex rules for `REPORT_GENERATION`, `DOCUMENT_ANALYSIS`, and `TOOL_SELECTION` before `SUMMARIZATION` in `classifyTask()`.
2. **`server.js`**: Mount `routerRoutes` at `/api/router` (if router HTTP visibility is desired).
3. **`ollamaClient.js` & `ollamaProvider.js`**: Preserve `lastError.code` / `lastError.status` when throwing from `OllamaClient.generate()`, and forward `prompt_eval_count`, `eval_count`, `total_duration` from Ollama responses.
4. **`hybridRouterClient.js`**: Add `'structured_output'` to `requiredCapabilities` when `expectedOutputFormat === 'json'` (or callers explicitly request JSON).
5. **`config/models.json`**: Reconcile `capabilities` vs `supportedTaskTypes` and populate `costTier` (`local` / `free`).
6. **Tests**: Add unit tests for B1–B6 and B8–B9; update `tests/hybrid-router-integration-verify.js` once B1 is fixed.

---

## 18. Final Milestone Decision & Answers to Section 13

| # | Question | Answer |
|---|---|---|
| 1 | Are all five approved models correctly integrated? | **Yes in config/registry** (exact 5 models, zero deprecated). Local live reachability is currently blocked. |
| 2 | Can FlowPack intelligently select models based on task requirements? | **Partially** — hard capability filtering works, but `classifyTask()` misses key task types and `executeWithFallback()` diverges from `getRoutingDecision()`. |
| 3 | Does it select the lowest-resource capable model? | **Partially** — `resourceTier` sorting works, but overrides `preferences` on `INTENT_CLASSIFICATION` and `LOCAL_REASONING`. |
| 4 | Can it automatically escalate to stronger models? | **Yes on failure/capability**, **no proactively** (`cloudReasoningBeneficial` is unused). |
| 5 | Does fallback work correctly? | **Partially** — falls back cleanly across all 9 failure modes, but ignores `Retry-After`, mishandles `AUTHENTICATION_FAILED` cooldown, ignores `fallbackEligible`, and never logs `decisions`. |
| 6 | Can one workflow use multiple models at the subtask level? | **Yes** (architecturally verified per phase via `modelAdapter.invoke()` and `HybridRouterClient`). |
| 7 | Does actual model generation work? | **Yes for cloud** (`Nemotron 3.5 Lightning`: full PASS; `Gemma 4 31B`: text PASS, JSON `503`); **BLOCKED for all 3 local Ollama models**. |
| 8 | Are local and cloud providers working? | **Cloud: YES (Gemma intermittent `503`). Local: NO (all 3 LAN hosts unreachable).** |
| 9 | Is the Planner correctly integrated? | **Yes** (mocked/offline verified; strict JSON mapping validation; no silent offline fallback). |
| 10 | Is Agent and tool execution correctly integrated? | **Yes** (Zod validation, permission checks, risk/approval gates, live tool calling verified on Nemotron). |
| 11 | Are document-processing capabilities working? | **Yes** (`.txt`, `.pdf`, `.docx`, `.pptx`, `.xlsx` all passed live parsing + error handling). |
| 12 | Are all safety and recovery mechanisms preserved? | **Yes** (all security, approval, snapshot, undo, and reliability suites passed; OS symlink test skipped). |
| 13 | Is the system ready for real-world usage? | **No** — bring local Ollama hosts online, stabilize Gemma JSON availability, and fix defects B1–B6 / B8–B9 first. |

### Final Verdict: **`NOT COMPLETE`**

FlowPack's foundation is strong, secure, and clean, and `cloud-nemotron-lightning` plus deterministic document processing are production-quality today. Fixing defects B1–B9 and completing live local Ollama verification will move the system to `COMPLETE`.
