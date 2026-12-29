const fs = require('fs');
const path = require('path');

const CONFIG_PATH = path.join(__dirname, '..', '..', 'config', 'models.json');
const TEMPLATE_PATH = path.join(__dirname, '..', '..', 'config', 'models.example.json');
const statuses = new Map();
let overrides = new Map();

function resolveOllamaBaseUrl(entry, section, env = process.env) {
  return String(entry.baseUrl || env.OLLAMA_BASE_URL || env.OLLAMA_URL || section.baseUrl || '').trim().replace(/\/+$/, '');
}

function resolveOpenRouterApiKey(entry, env = process.env) {
  const envName = String(entry.apiKeyEnv || '').trim();
  if (envName) return String(env[envName] || '');
  return String(env.OPENROUTER_API_KEY || '');
}

function readConfiguration() {
  const file = fs.existsSync(CONFIG_PATH) ? CONFIG_PATH : TEMPLATE_PATH;
  let config;
  try { config = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw new Error(`Model configuration at ${file} is not valid JSON.`); }
  const all = [];
  for (const provider of ['ollama', 'openrouter']) {
    const section = config?.[provider];
    if (!section || !Array.isArray(section.models)) continue;
    for (const entry of section.models) {
      if (!entry || typeof entry.id !== 'string' || typeof entry.name !== 'string') continue;
      const actualId = String(entry.modelName || '').trim();
      const override = overrides.get(entry.id);
      const baseUrl = provider === 'ollama'
        ? resolveOllamaBaseUrl(entry, section)
        : String(section.baseUrl || 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
      const apiKeyEnv = provider === 'openrouter' ? String(entry.apiKeyEnv || '').trim() : '';
      const apiKey = provider === 'openrouter' ? resolveOpenRouterApiKey(entry) : '';
      all.push({ id: entry.id, name: entry.name, provider, modelName: actualId, enabled: override ?? entry.enabled !== false, configured: Boolean(actualId), baseUrl, apiKeyEnv, apiKey,
        verified: entry.verified === true, capabilities: Array.isArray(entry.capabilities) ? entry.capabilities : [],
        supportedTaskTypes: Array.isArray(entry.supportedTaskTypes) ? entry.supportedTaskTypes : [],
        contextWindow: Number.isFinite(entry.contextWindow) ? entry.contextWindow : null,
        maxOutputTokens: Number.isFinite(entry.maxOutputTokens) ? entry.maxOutputTokens : null,
        preferredFor: Array.isArray(entry.preferredFor) ? entry.preferredFor : [], priority: Number(entry.priority || 0),
        costTier: entry.costTier || 'unknown', latencyTier: entry.latencyTier || 'unknown', resourceTier: Number.isFinite(entry.resourceTier) ? entry.resourceTier : null,
        fallbackEligible: entry.fallbackEligible !== false });
    }
  }
  return all;
}

function checkModelConfiguration(model) {
  if (!model) return { valid: false, reason: 'Model not found.' };
  if (!model.enabled) return { valid: false, reason: 'Model is disabled.' };
  if (!model.modelName) return { valid: false, reason: 'Actual model identifier is not configured.' };
  if (!model.baseUrl) return { valid: false, reason: `${model.provider} base URL is not configured.` };
  if (model.provider === 'ollama') {
    try {
      const url = new URL(model.baseUrl);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('unsupported protocol');
    } catch {
      return { valid: false, reason: 'Ollama base URL must be a valid http:// or https:// URL.' };
    }
  }
  if (model.provider === 'openrouter' && !model.apiKey) return { valid: false, reason: `${model.apiKeyEnv || 'OPENROUTER_API_KEY'} is not configured.` };
  return { valid: true, reason: null };
}

function publicModel(model) {
  if (!model) return null;
  const status = statuses.get(model.id) || {};
  const { baseUrl, apiKey, apiKeyEnv, ...safe } = model;
  return { ...safe, generationVerified: Boolean(status.generationVerified || model.verified), connectionStatus: status.connectionStatus || 'unknown', availabilityStatus: status.availabilityStatus || (model.configured ? 'unknown' : 'not_configured'), lastCheckedAt: status.lastCheckedAt || null, configuration: checkModelConfiguration(model) };
}
function getAllModels() { return readConfiguration().map(publicModel); }
function getModel(id) { return publicModel(readConfiguration().find((model) => model.id === id)); }
function getRawModel(id) { return readConfiguration().find((model) => model.id === id) || null; }
function filterByProvider(provider) { return readConfiguration().filter((model) => model.provider === provider).map(publicModel); }
function setEnabled(id, enabled) {
  if (!readConfiguration().some((model) => model.id === id)) return false;
  overrides.set(id, Boolean(enabled));
  return true;
}
function setStatus(id, status) { statuses.set(id, { ...status, lastCheckedAt: new Date().toISOString() }); }
function refreshAvailability(checker) { return Promise.all(readConfiguration().map(async (model) => { const result = await checker(model); setStatus(model.id, result); return publicModel(model); })); }
function resetRuntimeState() { statuses.clear(); overrides = new Map(); }

module.exports = { getAllModels, getModel, getRawModel, filterByProvider, setEnabled, checkModelConfiguration, refreshAvailability, setStatus, resetRuntimeState, resolveOllamaBaseUrl, resolveOpenRouterApiKey };
