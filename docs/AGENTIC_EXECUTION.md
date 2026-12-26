# Agentic workflow execution

FlowPack now uses one local Gemini loop for installed workflows. The selected workflow definition and user instruction become model context; Gemini can call registered tools over several turns. The local backend validates each call with Zod and the existing `sandboxGuard` before touching the workspace.

## Tools

- Discovery: `list_files`, `get_file_metadata`, and `search_files`.
- Text/document input: `read_file`, `read_text_file`, and `read_document` for PDF, DOCX, XLSX, TXT, Markdown, CSV, JSON, and log files. Legacy binary XLS is not supported.
- File operations: `create_folder`, `rename_file`, `move_file`, `copy_file`, and `delete_file`.
- Outputs: `generate_report` writes Markdown, PDF, or DOCX. `create_spreadsheet` writes a real XLSX workbook and reopens it to verify the worksheet structure.
- `organize_files` remains available for validated batches of moves.

Text and extracted document content are bounded before the tool result is returned to Gemini. Generated documents and source files stay on the local machine; FlowPack does not upload them to Supabase. Tool timelines and event logs omit extracted content and report/spreadsheet bodies.

## Workspace context and adaptive planning

Before Gemini receives permission to plan tool calls, FlowPack scans the selected target using the installed READ grant and the existing sandbox guard. The local context snapshot records folders, empty folders, file extensions, sizes, modification times, bounded SHA-256 fingerprints, supported and known unsupported formats, duplicate filenames, classification evidence, and warnings. Hidden directories and build/dependency folders are skipped; symlinks are not followed. Document extraction for classification runs locally through the Phase 2 document reader and is size and count limited. Only compact classification metadata is included in the initial context sent to Gemini.

The Execution Monitor shows the real scan summary and proposed mappings. If multiple discovered folders plausibly match an expected subject, the task pauses for a path-specific answer. Otherwise the user reviews the context, may reject individual mappings, and confirms before the model can call tools. Gemini then plans from the confirmed snapshot. Before a batch containing writes executes, the monitor previews the registered tools, paths, arguments, and risk so the user can confirm or reject the batch. Every tool call still passes the Zod registry and sandbox checks; source paths are also checked against the snapshot, and existing inputs are fingerprint checked before use. A changed input suspends remaining calls from that model turn, refreshes the affected parent directory, and gives Gemini the updated context for replanning. Retry rescans its requested source before retrying.

## Review lifecycle

The agent task itself is the persisted execution and review record. A successful task remains in `completed` until the user chooses Keep or Undo All. Keep persists `reviewDecision: kept` and a `keptAt` timestamp; `GET /api/history` derives the visible history cards from those records and returns only the workflow name, keep date, and original user instruction. Failed, denied, cancelled, pending, and reverted tasks do not appear in that history.

Undo All uses that task’s own snapshot and processes it in reverse order. Existing filesystem checks refuse to overwrite later changes and report skipped conflicts. A partial result stays persisted as `undo_partial`; the monitor exposes a safe retry while the task is not kept. The immutable audit ledger records Keep and undo decisions separately from the visible history card.

The folder selector lists directories within the installed workflow’s READ grants. It does not request arbitrary browser filesystem access. Imported JSON packages are checked for a numeric version, supported fields, plain-text prompt fields, permission arrays, path boundaries, and well-formed steps. Duplicate IDs are rejected. AWF is rejected because the repository does not define an AWF package format.

The snapshot is stored with the local task JSON. It contains bounded metadata and classification results, not full document bodies. Context endpoints return the sanitized task snapshot without internal fingerprints or permission grants. No automatic Supabase synchronization is added.

Context scan limits can be tuned with `CONTEXT_MAX_DEPTH` (10), `CONTEXT_MAX_FILES` (1000), `CONTEXT_SCAN_TIMEOUT_MS` (15000), `CONTEXT_MAX_FINGERPRINT_BYTES` (2097152), `CONTEXT_MAX_RESULTS` (1200), and `CONTEXT_MAX_CONTENT_FILES` (20). Values are bounded in code by the corresponding traversal and extraction behavior.

## Permissions and approvals

Workflow runs are limited to the target and capabilities accepted during workflow installation. The engine rechecks canonical paths and permissions for each operation. Symlink/junction escapes, protected paths, and targets outside `sandbox_demo/` or `WORKSPACE_ROOT` are rejected. Renames preserve file extensions unless the instruction explicitly requests a change. Existing output replacement requires approval. Deletion is unavailable unless the workflow has a matching approved delete prefix; approved deletion moves a file to `.flowpack-trash` and records recovery data.

Snapshots support undo for completed file changes. Undo is best effort and verifies the target remains under an allowed local root. Cancel stops future calls after the current safe operation and does not reverse completed work.

## Execution controls and limits

The monitor offers pause, resume, cancel, retry, approval, and the existing undo action. Local state is written to `data/agent_tasks.json`; filesystem recovery entries are stored under `data/snapshots/`. A process restart preserves local task records and snapshots, but an in-flight Gemini request is not resumed automatically. Resume continues from the saved queued tool calls when available.

Defaults can be changed in `.env`:

| Variable | Default | Purpose |
| --- | ---: | --- |
| `AGENT_MAX_REPLANS` / `AGENT_MAX_ITERATIONS` | 16 | Maximum Gemini turns |
| `AGENT_MAX_TOOL_CALLS` | 40 | Maximum tool calls per task |
| `AGENT_MAX_RETRIES` | 2 | Explicit retries of failed tools |
| `AGENT_MAX_EXECUTION_TIME` | 600000 | Execution time limit in milliseconds |
| `AGENT_MAX_DOCUMENT_BYTES` | 5242880 | Maximum document size in bytes |
| `AGENT_MAX_SEARCH_RESULTS` | 200 | Maximum list results |

## Local and cloud persistence

The static app uses the local execution API (`POST /api/executions`) and existing local single-user boundary. These endpoints do not claim multi-user authentication. Supabase CRUD remains under `/api/persistence/*`, where the bearer token is verified server-side and RLS is enforced through a user-scoped client. This phase does not add a background outbox or sync local tasks into Supabase. Use the explicit cloud API for cloud records; do not infer cloud success from a local execution.

## API

- `POST /api/executions` starts an installed workflow in the background.
- `GET /api/executions` lists local executions.
- `GET /api/executions/:id` returns local execution status and summary.
- `GET /api/executions/:id/steps` and `/events` return local history.
- `POST /api/executions/:id/pause`, `/resume`, `/cancel`, `/retry`, and `/approve` control the task.

The existing `/api/workflows/:id/agent-run` endpoint remains supported by the monitor.
