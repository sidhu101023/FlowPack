# FlowPack (v1.0) — Build Once, Share Forever

**FlowPack** is a standalone, local-first agentic workflow prototype built for the **RP-3 ("Build Once, Share Forever")** hackathon evaluation round. Because the Rings SDK is unavailable in this round, FlowPack runs as a self-contained Node.js + Express local agent with a zero-build light-mode web UI and synthetic sandbox folders (`./sandbox_demo/`).

---

## 1. Project Overview

FlowPack lets users package repeatable folder/file tasks as portable `.flow.json` workflow files, review required folder permissions upfront before installing, execute workflows adaptively on local synthetic directories with human-in-the-loop safety gates, inspect bilingual plain-language audit logs (**English and Marathi**), and cleanly roll back any run via file-level undo snapshots.

---

## 2. RP-3 Requirement Mapping

| RP-3 Requirement | How FlowPack Implements It | Key Files / Endpoints |
|---|---|---|
| **Single `.flow.json` Packaging** | Portable JSON schema declaring metadata, steps, summary filename, and `READ` / `WRITE` / `ALLOWED_DELETE_PREFIXES` permissions. | `./workflows/*.flow.json` |
| **Workflow Import & Permission Review** | JSON uploads are schema/version checked, sandbox-boundary checked, rejected on duplicate IDs, and sent through the permission review modal before installation. AWF is not accepted because this project has no AWF format specification. | `POST /api/workflows/import`, `POST /api/workflows/:id/install`, `./data/installed.json` |
| **Adaptive Multi-Step Execution** | Scans real sandbox folders, detects unmapped `/drafts` subfolders, normalizes filenames (e.g., `RollNo_Name_Subject.pdf`), and surfaces adaptation callouts in the timeline. | `src/planner.js`, `src/runner.js`, `POST /api/runs/start` |
| **Approval Gate for Risky Actions** | Existing-file overwrites (e.g., `summary_report.md`) pause execution in `"waiting_approval"` and present the amber Safety Gate 1 (`Approve & Proceed` / `Deny Action`). | `POST /api/runs/:id/approve`, `POST /api/runs/:id/deny` |
| **Blocked Unsafe Outside-Folder Delete** | Strict path-sandbox guard checks `path.resolve` + `fs.realpathSync` + installed grants before every FS call; outside deletes (e.g., `protected_outside/temp_archive.zip`) throw `BLOCKED` and trigger Safety Gate 2 without mutating disk. | `src/sandboxGuard.js` (`assertPathPermission`, `createGuardedFs`) |
| **Plain-Language EN / MR Audit Log** | The live execution monitor presents every agent event in English and Marathi. Original hash-chained ledger records remain intact. | `src/storage.js`, `GET /api/agent/:taskId/history`, `./data/audit_ledger.jsonl` |
| **Undo Rollback** | Captures before/after paths and base64 file backups per run in `./data/snapshots/<runId>.json` and reverts created/overwritten files cleanly. | `POST /api/runs/:id/undo`, `./data/snapshots/<runId>.json` |
| **Dry-Run Preview** | Validates permissions and computes planned mutations (`plannedMutations`) without touching any files on disk. | `POST /api/runs/start` (`dryRun: true`) |
| **Execution Review & History** | Successful Gemini executions stay in local persistence until Keep or Undo All. Safe undo reports conflicts; only kept tasks appear in the minimal history list. | `POST /api/agent/:taskId/keep`, `POST /api/agent/:taskId/undo`, `GET /api/history` |
| **Gallery** | `Library` and `My Workflows` are backend-driven. Browse and permission review use centered modals; Use selects the installed workflow without starting it. | `public/index.html`, `public/app.js`, `GET /api/workflows` |

---

## 3. Architecture & Security Summary

- **Strict Path-Sandbox Guard (`src/sandboxGuard.js`)**:
  - Every `READ`, `WRITE`, `RENAME`, `OVERWRITE`, and `DELETE` passes through `checkPathPermission` / `assertPathPermission`.
  - Uses `path.resolve` and `fs.realpathSync` on the nearest existing ancestor to block directory traversal, UNC network paths (`\\server\share`), Windows system paths, and `./sandbox_demo/protected_outside/`.
  - Validates imported `.flow.json` permissions at import time (`POST /api/workflows/import`) and enforces approved grants from `./data/installed.json` at runtime.
- **Immutable Audit Logs (`src/storage.js`)**:
  - Run logs are persisted in `./data/runs.json` and appended with SHA-256 integrity hashes to `./data/audit_ledger.jsonl`. Undo marks runs as `"undone"` and appends an `UNDONE` audit event without erasing history.
- **Gemini Agent (`src/agent.js`)**:
  - Uses the official `@google/genai` SDK with a schema-validated tool registry and iterative function calling. Tool operations recheck the existing sandbox grants before file access.
  - Local execution state and the event timeline are stored in `data/agent_tasks.json`; reversible file snapshots are written to `data/snapshots/agent-<id>.json` and can be rolled back through the agent API.
- **Workflow Planner (`src/planner.js`)**:
  - Gemini is used when `GEMINI_API_KEY` is configured. API errors are reported instead of silently substituting an offline plan. `PLANNER_MODE=offline` explicitly selects the deterministic fallback. Ollama remains available when configured and Gemini is not.
- **Sandbox Policy**:
  - Agent paths are constrained to `./sandbox_demo/` or the configured `WORKSPACE_ROOT`; `protected_outside/`, traversal, symlink escapes, drive roots, and paths outside the configured roots are blocked.
- **Dependency Preparation**:
  - Supabase email/password account registration, sign-in, recovery, profile and sign-out are available at `/account`. Sessions stay in encrypted backend-managed `HttpOnly` cookies. Google Drive uses the verified account identity when signed in; account auth does not gate local workflows. Existing local JSON storage remains active; cloud persistence is not automatically synchronized. See [Supabase setup](docs/SUPABASE_SETUP.md).
  - `pdf-parse`, `mammoth`, `exceljs`, `docx`, and `pdfkit` power local document extraction and real PDF, DOCX, and XLSX output. Document text is bounded before being provided to Gemini and is not sent to Supabase.
  - The frontend is the existing static HTML/CSS/JavaScript application. React and Vite are not configured.

---

## 4. Gemini API Setup

1. Create an API key in [Google AI Studio](https://aistudio.google.com/app/apikey).
2. Copy `.env.example` to `.env` and set `GEMINI_API_KEY` to the key. `.env` is ignored by Git and never sent to the browser.
3. Set `GEMINI_MODEL` to a model enabled for your key. FlowPack does not assume the model list is permanent. Requests use a 45 second timeout and retry transient failures twice by default (`GEMINI_TIMEOUT_MS`, `GEMINI_RETRIES`).

```powershell
Copy-Item .env.example .env
notepad .env
```

## 5. Workflow Execution with Gemini

There is no separate Gemini page. Choose an installed workflow and click **Use** to open Execution Monitor. The monitor sends the workflow definition, target path, and requested changes to `POST /api/workflows/:id/agent-run`. Gemini selects tool calls dynamically; FlowPack validates each call, applies per-run READ/WRITE scope, executes through the sandbox guard, and sends actual results back to Gemini. Existing-file overwrites pause for approval. Tasks stop after 16 model turns by default (`AGENT_MAX_ITERATIONS`).

Before Gemini plans operations, FlowPack scans the selected authorized target and presents its real folders, supported files, warnings, and proposed mappings in Execution Monitor. Ambiguous mappings pause for a specific user answer; otherwise the user can reject mappings and confirm the context preview. Before each model batch containing writes executes, FlowPack previews the proposed registered tools and paths for confirmation. The local snapshot uses bounded fingerprints to detect source changes before operations and refreshes changed paths before replanning. Context scan bounds are configurable with `CONTEXT_MAX_DEPTH`, `CONTEXT_MAX_FILES`, `CONTEXT_SCAN_TIMEOUT_MS`, `CONTEXT_MAX_FINGERPRINT_BYTES`, `CONTEXT_MAX_RESULTS`, and `CONTEXT_MAX_CONTENT_FILES`.

Targets must be inside `sandbox_demo/` or the configured `WORKSPACE_ROOT` (defaults to `./user_workspace`). Absolute paths are accepted only when their canonical location stays inside one of those roots. To work on a folder under Documents, set `WORKSPACE_ROOT` to a dedicated folder in `.env`; FlowPack rejects paths outside it, protected paths, drive roots, the project root, and your home folder.

The tool registry includes `list_files`, `get_file_metadata`, `read_text_file`/`read_file`, `search_files`, `create_folder`, `rename_file`, `move_file`, `copy_file`, `delete_file`, `read_document`, `generate_report`, `create_spreadsheet`, and the existing `organize_files`. It can extract PDF, DOCX, XLSX, TXT, Markdown, CSV, JSON, and log data; generate actual PDF, DOCX, Markdown, and XLSX files; and move approved deletes into recoverable trash. Legacy `.xls` binaries are not supported by ExcelJS.

Execution controls are available from the monitor and `/api/executions/:id/{pause,resume,cancel,retry,approve}`. Tool calls, model turns, document size, execution duration, and retries have server-side caps configurable with `AGENT_MAX_REPLANS` (or `AGENT_MAX_ITERATIONS`), `AGENT_MAX_TOOL_CALLS`, `AGENT_MAX_RETRIES`, `AGENT_MAX_EXECUTION_TIME`, `AGENT_MAX_DOCUMENT_BYTES`, and `AGENT_MAX_SEARCH_RESULTS`. Local task endpoints use the existing single-user local application boundary; they do not claim multi-user authentication. Cloud CRUD remains separately bearer-token authenticated under `/api/persistence/*` and the engine does not background-sync local tasks to Supabase.

## 6. Windows Setup & Run Guide (PowerShell)

```powershell
# 1. Navigate to the project root
cd C:\Users\Siddharth\.gemini\antigravity\scratch\flowpack

# 2. Install dependencies (first time only)
npm install

# 3. Configure Gemini (first time only)
Copy-Item .env.example .env
notepad .env

# 4. Start the FlowPack server (default http://127.0.0.1:3456)
npm start
```

- **Optional custom port**:
  ```powershell
  $env:PORT=3457; npm start
  ```
- **Offline workflow planner** (explicit): set `PLANNER_MODE=offline` in `.env`.
- **One-Click Demo Reset**:
  - Click **`↻ Reset Demo`** in the top navigation bar of the UI, **or** call:
  ```powershell
  Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:3456/api/demo/reset"
  ```
- **Run Automated Verification Suite**:
  ```powershell
  npm test
  ```

- **Run the real Gemini API integration check** (requires a valid `.env` key and configured model; this makes a live Google API request):
  ```powershell
  npm run test:gemini
  ```

---

## 7. 2-Minute Must-Show Demo Script

1. Open **My Workflows** and click **Use** on an installed workflow.
2. Select one of the folders offered inside its approved READ permissions and enter the task description.
3. Click **Run Workflow**. Review Gemini’s workspace context and actual operation plan, then accept or deny the requested step.
4. After success, review the bilingual Audit Log and output. Choose **Keep** to save the history card or **Undo All** to safely reverse this execution’s mutations.
5. Open **Audit History** to see only executions finalized with Keep.

Workflow package imports accept `.json` only. `.awf` is intentionally rejected until a package format is specified and validated.
