require('dotenv').config();
const { getAllModels, getRawModel, checkModelConfiguration, setStatus } = require('../../src/models/modelRegistry');
const { providers, TEST_PROMPT } = require('../../src/models/modelManager');

function statusFor(model, config, state, result) {
  if (!config.valid) return model.configured ? 'FAIL' : 'NOT CONFIGURED';
  if (state?.availabilityStatus === 'model_not_installed') return 'MODEL NOT INSTALLED';
  if (result?.error?.code === 'RATE_LIMITED') return 'RATE LIMITED';
  if (state?.connectionStatus === 'unavailable' || state?.connectionStatus === 'timeout' || result?.error?.code === 'PROVIDER_UNAVAILABLE') return 'PROVIDER UNAVAILABLE';
  return result?.success ? 'PASS' : 'FAIL';
}
async function main() {
  const report = [];
  for (const safeModel of getAllModels()) {
    const model = getRawModel(safeModel.id);
    const config = checkModelConfiguration(model);
    if (!config.valid) { report.push({ model: model.name, provider: model.provider, configuration: model.configured ? 'INVALID' : 'NOT CONFIGURED', connection: 'SKIPPED', response: 'SKIPPED', latency: '—', status: statusFor(model, config) }); continue; }
    let state; let result;
    try {
      state = await providers[model.provider].checkAvailability(model); setStatus(model.id, state);
      if (state.availabilityStatus === 'model_not_installed') { report.push({ model: model.name, provider: model.provider, configuration: 'PASS', connection: state.connectionStatus, response: 'SKIPPED', latency: '—', status: 'MODEL NOT INSTALLED' }); continue; }
      const started = Date.now();
      const generated = await providers[model.provider].generate(model, TEST_PROMPT, {});
      result = { success: typeof generated.response === 'string' && generated.response.trim().length > 0, latencyMs: Date.now() - started, error: null };
      if (!result.success) result.error = { code: 'INVALID_RESPONSE' };
    } catch (error) { result = { success: false, latencyMs: null, error: { code: error.code || 'REQUEST_FAILED' } }; }
    report.push({ model: model.name, provider: model.provider, configuration: 'PASS', connection: state?.connectionStatus || 'unknown', response: result.success ? 'PASS' : 'FAIL', latency: result.latencyMs === null ? '—' : `${result.latencyMs} ms`, status: statusFor(model, config, state, result) });
  }
  console.table(report.map(({ model, provider, configuration, connection, response, latency, status }) => ({ Model: model, Provider: provider, Configuration: configuration, Connection: connection, Response: response, Latency: latency, Status: status })));
  const passed = report.filter((item) => item.status === 'PASS').length;
  console.log(`Live model checks passed: ${passed}/${report.length}. NOT CONFIGURED entries were skipped; unit mocks are not counted as live connections.`);
}
main().catch((error) => { console.error(error.message); process.exitCode = 1; });
