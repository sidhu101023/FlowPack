# Local workflow library and portable packages

Each FlowPack Local Agent uses one durable state directory. The default is `./data`; set `FLOWPACK_DATA_DIR` before starting the agent to use another directory. Keep one directory per computer or independent agent. Workflow definitions, installations, runs, agent tasks, snapshots, audit entries, and n8n webhook mappings are stored under that directory. The shared backend database is not used for Gallery installation state.

Installed workflows can be exported as `.flowpack` ZIP packages. A package contains `manifest.json` and `workflow.json`; the manifest records the package and workflow versions, compatibility declaration, dependency and environment requirements, and a SHA-256 digest of the canonical workflow definition. Packages do not include local installation grants, run history, audit history, or fields named like credentials.

Import accepts `.flowpack` plus the existing constrained `.json` workflow packages. Import previews are temporary and expire after ten minutes. The confirmation request records the user-approved actions and grants locally. An ID collision requires an explicit replacement checkbox, including when the incoming version differs.

## n8n configuration

The existing n8n integration already reads `N8N_BASE_URL` and `N8N_API_KEY` from the Local Agent process environment and keeps webhook mappings in the Local Agent data directory. Configure each computer's local `.env` and `FLOWPACK_DATA_DIR` separately, then restart that agent. The browser receives only configured/connection status, never the API key. This preserves the current working environment configuration and does not migrate or overwrite it. Sharing one n8n instance remains possible by deliberately using the same URL and key on multiple agents.

## Current workflow model boundary

The current Gallery definitions contain descriptive workflow metadata, task statements in `whatItDoes`, permission declarations, and display steps. Runtime execution is implemented by FlowPack's registered Local Agent tools; definitions do not currently contain executable node graphs, arbitrary agent instructions, dependency installers, or package-provided execution code. The importer rejects unknown definition fields and dependencies rather than executing them. Portable packages preserve the complete supported definition that exists today.
