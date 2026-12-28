require('dotenv').config();
const fs = require('fs');
const manager = require('../../src/models/modelManager');
const registry = require('../../src/models/modelRegistry');

const expected = [
  { id: 'cloud-nemotron-ultra', keyEnv: 'OPENROUTER_API_KEY_NEMOTRON_ULTRA', label: 'Nemotron 3 Ultra' },
  { id: 'cloud-gemma-26b', keyEnv: 'OPENROUTER_API_KEY_GEMMA', label: 'Gemma 4 26B A4B' },
  { id: 'cloud-nemotron-lightning', keyEnv: 'OPENROUTER_API_KEY_NEMOTRON_LIGHTNING', label: 'Nemotron 3.5 Lightning' }
];

function finalStatus(result) {
  if (result.success && typeof result.response === 'string' && result.response.trim()) return 'CONNECTED';
  switch (result.error?.code) {
    case 'MODEL_NOT_CONFIGURED':
    case 'NOT_CONFIGURED': return 'NOT CONFIGURED';
    case 'AUTHENTICATION_FAILED': return 'AUTHENTICATION FAILED';
    case 'MODEL_NOT_FOUND': return 'MODEL NOT FOUND';
    case 'RATE_LIMITED': return 'RATE LIMITED';
    case 'PAYMENT_REQUIRED': return 'INSUFFICIENT CREDITS';
    default: return 'CONNECTION FAILED';
  }
}

async function main() {
  const configPath = require('path').join(__dirname, '..', '..', 'config', 'models.json');
  const fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const envFile = require('path').join(__dirname, '..', '..', '.env');
  const envFileValues = fs.existsSync(envFile) ? require('dotenv').parse(fs.readFileSync(envFile)) : {};
  const rows = [];
  const args = process.argv.slice(2);
  const skipGenerationIds = new Set(args.filter((arg) => arg.startsWith('--skip-generation=')).map((arg) => arg.slice('--skip-generation='.length)));
  const maxTokens = Number(args.find((arg) => arg.startsWith('--max-tokens='))?.split('=')[1] || 256);
  const selectedId = args.find((arg) => !arg.startsWith('--'));
  const modelsToCheck = selectedId ? expected.filter((model) => model.id === selectedId) : expected;
  if (!modelsToCheck.length) throw new Error('Unknown OpenRouter model selection.');
  for (const expectedModel of modelsToCheck) {
    const configured = fileConfig.openrouter?.models?.find((model) => model.id === expectedModel.id);
    const runtimeModel = registry.getRawModel(expectedModel.id);
    const keyLoaded = Boolean(process.env[expectedModel.keyEnv]?.trim());
    const keyPresentInEnvFile = Boolean(envFileValues[expectedModel.keyEnv]?.trim());
    const configuration = Boolean(configured && configured.modelName?.trim() && configured.apiKeyEnv === expectedModel.keyEnv && keyLoaded && fileConfig.openrouter?.baseUrl === 'https://openrouter.ai/api/v1' && configured.enabled === true);
    let keyCheck;
    let result;
    if (!configuration || !runtimeModel) {
      keyCheck = { success: false, error: { code: 'NOT_CONFIGURED', message: 'Configuration validation failed; key authentication was not attempted.' } };
      result = { success: false, error: { code: 'MODEL_NOT_CONFIGURED', message: !configured ? 'Model entry is missing from config/models.json.' : !configured.modelName?.trim() ? 'modelName is blank.' : !keyLoaded ? `${expectedModel.keyEnv} is missing or empty in .env.` : configured.apiKeyEnv !== expectedModel.keyEnv ? `apiKeyEnv must be ${expectedModel.keyEnv}.` : !fileConfig.openrouter?.baseUrl ? 'OpenRouter base URL is missing.' : 'Model is disabled or unavailable in runtime configuration.' } };
    } else {
      keyCheck = await manager.checkOpenRouterKey(expectedModel.id);
      result = skipGenerationIds.has(expectedModel.id)
        ? { skipped: true }
        : await manager.testModel(expectedModel.id, { prompt: 'Reply with a short confirmation that you can generate text. Do not provide analysis.', maxTokens, timeoutMs: 120000 });
    }
    rows.push({ model: expectedModel.label, modelId: configured?.modelName || '(blank)', keyVariable: configured?.apiKeyEnv === expectedModel.keyEnv ? expectedModel.keyEnv : '(incorrect)', keyLoaded: keyLoaded ? 'yes' : 'no', keyPresentInEnvFile: keyPresentInEnvFile ? 'yes' : 'no', keyAuthentication: keyCheck.success ? `PASS (HTTP ${keyCheck.httpStatus})` : `FAIL (${keyCheck.error?.code || 'unknown'})`, keyInfo: keyCheck.keyInfo || null, keyError: keyCheck.error || null, baseUrl: fileConfig.openrouter?.baseUrl || '(blank)', enabled: configured?.enabled === true ? 'yes' : 'no', generation: result.skipped ? 'SKIPPED' : result.success ? `PASS (HTTP ${result.httpStatus})` : 'FAIL', status: result.skipped ? 'SKIPPED' : finalStatus(result), durationMs: result.latencyMs ?? result.error?.details?.requestDurationMs ?? null, provider: result.providerName || result.error?.details?.provider || null, error: result.success || result.skipped ? null : result.error || { message: 'No response.' } });
  }
  console.table(rows.map(({ model, modelId, keyVariable, keyLoaded, keyPresentInEnvFile, keyAuthentication, baseUrl, enabled, generation, durationMs, provider, status }) => ({ Model: model, 'OpenRouter ID': modelId, 'Key variable': keyVariable, 'Key in .env': keyPresentInEnvFile, 'Key loaded': keyLoaded, Authentication: keyAuthentication, 'Base URL': baseUrl, Enabled: enabled, Generation: generation, 'Duration ms': durationMs, Provider: provider, Status: status })));
  for (const row of rows) {
    console.log(`${row.model} key metadata (safe fields only): ${JSON.stringify(row.keyInfo || row.keyError)}`);
    if (row.error) console.log(`${row.model} generation diagnostic: ${JSON.stringify(row.error)}`);
  }
  const tested = rows.filter((row) => row.status !== 'SKIPPED');
  const connected = tested.filter((row) => row.status === 'CONNECTED').length;
  console.log(`Actual generation connections: ${connected}/${tested.length}; skipped: ${rows.length - tested.length}. Key values are never printed.`);
  if (tested.some((row) => row.status !== 'CONNECTED')) process.exitCode = 1;
}

main().catch((error) => { console.error(`OpenRouter verification failed before model tests: ${error.message}`); process.exitCode = 1; });
