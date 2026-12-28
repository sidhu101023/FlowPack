# FlowPack model provider setup

FlowPack exposes three independent Ollama laptops and three independent OpenRouter models through the model API. Each check and request uses only that model's URL and, for cloud entries, only its assigned API key. Existing Gemini, agent, and planner integrations remain available; hybrid task assignment is not part of this setup.

## Where to enter the values

Copy the template once:

```powershell
Copy-Item config/models.example.json config/models.json
```

Edit `config/models.json`:

- In the three `ollama.models[]` entries, enter that laptop's LAN address and port in `baseUrl`, for example `http://192.168.1.11:11434`. Also enter its exact installed tag in `modelName` (use `ollama list` on the laptop). Leave the other laptop entries pointed at their own addresses.
- In each `openrouter.models[]` entry, enter the exact model ID shown by OpenRouter in `modelName`. Keep the supplied `apiKeyEnv` value for that model.
- Set `enabled` per model as needed.

The model `baseUrl` wins. If it is blank, FlowPack falls back to `OLLAMA_BASE_URL`, then the legacy `OLLAMA_URL`, then the old `ollama.baseUrl` section value. Thus older single-laptop settings continue to work. The fallback should only be used for a model intentionally hosted at that one shared address.

Put the three real OpenRouter keys only in `.env`, each under the variable named by its model's `apiKeyEnv`:

```dotenv
OPENROUTER_API_KEY_NEMOTRON_ULTRA=
OPENROUTER_API_KEY_GEMMA=
OPENROUTER_API_KEY_NEMOTRON_LIGHTNING=
```

Each model uses only its assigned variable. A missing dedicated key does not fall back to another model's key. The older `OPENROUTER_API_KEY` remains supported only for older model configuration entries that have no `apiKeyEnv`. Never commit or share `.env`.

## Exact blank configuration template

```json
{
  "ollama": {
    "baseUrl": "",
    "models": [
      {
        "id": "local-qwen3-8b",
        "name": "Qwen3 8B",
        "modelName": "",
        "baseUrl": "",
        "enabled": true
      },
      {
        "id": "local-qwen3-4b",
        "name": "Qwen3 4B",
        "modelName": "",
        "baseUrl": "",
        "enabled": true
      },
      {
        "id": "local-llama-3.2-3b",
        "name": "Llama 3.2 3B",
        "modelName": "",
        "baseUrl": "",
        "enabled": true
      }
    ]
  },
  "openrouter": {
    "baseUrl": "https://openrouter.ai/api/v1",
    "models": [
      {
        "id": "cloud-nemotron-ultra",
        "name": "NVIDIA Nemotron 3 Ultra",
        "modelName": "",
        "apiKeyEnv": "OPENROUTER_API_KEY_NEMOTRON_ULTRA",
        "enabled": true
      },
      {
        "id": "cloud-gemma-26b",
        "name": "Google Gemma 4 26B A4B",
        "modelName": "",
        "apiKeyEnv": "OPENROUTER_API_KEY_GEMMA",
        "enabled": true
      },
      {
        "id": "cloud-nemotron-lightning",
        "name": "NVIDIA Nemotron 3.5 Lightning",
        "modelName": "",
        "apiKeyEnv": "OPENROUTER_API_KEY_NEMOTRON_LIGHTNING",
        "enabled": true
      }
    ]
  }
}
```

Example LAN values only (replace with your actual laptop addresses):

| Model | `baseUrl` field | `modelName` field |
| --- | --- | --- |
| Qwen3 8B | Laptop 1 IP, port 11434 | Exact tag from Laptop 1 `ollama list` |
| Qwen3 4B | Laptop 2 IP, port 11434 | Exact tag from Laptop 2 `ollama list` |
| Llama 3.2 3B | Laptop 3 IP, port 11434 | Exact tag from Laptop 3 `ollama list` |

## Check laptop connectivity from Windows

Run from the FlowPack computer and enter the three laptop IPs when prompted:

```powershell
$Laptop1Ip = Read-Host 'Laptop 1 IP'
$Laptop2Ip = Read-Host 'Laptop 2 IP'
$Laptop3Ip = Read-Host 'Laptop 3 IP'

Test-NetConnection -ComputerName $Laptop1Ip -Port 11434
Invoke-RestMethod "http://${Laptop1Ip}:11434/api/tags"

Test-NetConnection -ComputerName $Laptop2Ip -Port 11434
Invoke-RestMethod "http://${Laptop2Ip}:11434/api/tags"

Test-NetConnection -ComputerName $Laptop3Ip -Port 11434
Invoke-RestMethod "http://${Laptop3Ip}:11434/api/tags"
```

Each laptop must run Ollama, have the corresponding model installed, allow inbound TCP 11434 on the private network, and configure Ollama to listen on a LAN-reachable interface. Do not expose Ollama directly to the public internet. FlowPack does not pull models automatically. One laptop being offline marks only its model unavailable; the other model checks continue.

## Test each model

Start FlowPack after saving the files:

```powershell
npm.cmd start
```

Then test models individually or as a group:

```powershell
Invoke-RestMethod http://localhost:3456/api/models
Invoke-RestMethod -Method Post http://localhost:3456/api/models/local-qwen3-8b/test
Invoke-RestMethod -Method Post http://localhost:3456/api/models/local-qwen3-4b/test
Invoke-RestMethod -Method Post http://localhost:3456/api/models/local-llama-3.2-3b/test
Invoke-RestMethod -Method Post http://localhost:3456/api/models/cloud-nemotron-ultra/test
Invoke-RestMethod -Method Post http://localhost:3456/api/models/cloud-gemma-26b/test
Invoke-RestMethod -Method Post http://localhost:3456/api/models/cloud-nemotron-lightning/test
Invoke-RestMethod -Method Post http://localhost:3456/api/models/test-all
```

For a custom prompt, use `POST /api/models/:id/generate` with JSON such as `{"prompt":"Explain what FlowPack is in two sentences.","temperature":0.2,"maxTokens":120}`. `npm.cmd run test:providers` tests mocked provider behavior and does not prove live connectivity. `npm.cmd run test:providers:live` sends real requests to configured models and reports each separately; configured cloud calls may incur charges.

## Status and troubleshooting

- `NOT CONFIGURED`: fill in that model's `modelName`; for Ollama, also fill in its `baseUrl` or a supported fallback; for OpenRouter, fill in the key variable named by `apiKeyEnv`.
- `MODEL NOT INSTALLED`: the addressed laptop responded but does not list the exact configured tag. Check `ollama list` on that laptop.
- `PROVIDER UNAVAILABLE` or timeout: check only that laptop's LAN IP, firewall, Ollama LAN listener, and port 11434. Other models continue independently. Request timeout defaults to 120 seconds; `OLLAMA_TIMEOUT_MS` or `OPENROUTER_TIMEOUT_MS` can override it.
- OpenRouter `401`: check that model's assigned key variable. `402` indicates an account/payment or credit issue. `429` indicates that account/model's rate limit; retry after the cooldown.
- OpenRouter model IDs and capabilities vary. Use each exact ID from its OpenRouter model page.

The model API never returns API-key values or Ollama URLs. API errors do not include credentials. The existing Gemini and College Submission Organizer paths are unchanged.
