const crypto = require('crypto');
const registry = require('./modelRegistry');
const manager = require('./modelManager');

const TYPES = ['INTENT_CLASSIFICATION','FILE_CLASSIFICATION','DOCUMENT_ANALYSIS','SUMMARIZATION','LOCAL_REASONING','COMPLEX_REASONING','AGENTIC_PLANNING','TOOL_SELECTION','STRUCTURED_OUTPUT','REPORT_GENERATION','CODE_ANALYSIS'];
const preferences = { INTENT_CLASSIFICATION:'local-qwen3-4b', FILE_CLASSIFICATION:'local-qwen3-4b', SUMMARIZATION:'local-llama-3.2-3b', LOCAL_REASONING:'local-qwen3-8b', STRUCTURED_OUTPUT:'local-qwen3-4b', DOCUMENT_ANALYSIS:'local-qwen3-4b', COMPLEX_REASONING:'local-qwen3-8b', AGENTIC_PLANNING:'local-qwen3-8b', CODE_ANALYSIS:'local-qwen3-8b', TOOL_SELECTION:'local-qwen3-4b', REPORT_GENERATION:'local-qwen3-4b' };
const health = new Map(); const decisions = [];
const MAX_DECISIONS = 100;
const cooldownMs = Number(process.env.ROUTER_COOLDOWN_MS || 60000);
function parseRetryAfterMs(value, fallbackMs = cooldownMs) {
  if (value === null || value === undefined || value === '') return fallbackMs;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds > 0) return Math.round(seconds * 1000);
  const dateMs = Date.parse(String(value));
  if (Number.isFinite(dateMs) && dateMs > Date.now()) return dateMs - Date.now();
  return fallbackMs;
}
function recordDecision(decision) {
  if (!decision) return decision;
  decisions.push({ at: new Date().toISOString(), ...decision });
  if (decisions.length > MAX_DECISIONS) decisions.splice(0, decisions.length - MAX_DECISIONS);
  return decision;
}
function classifyTask(input = {}) { const text = String(input.text || input.prompt || input.instruction || '').toLowerCase(); let type = input.taskType;
  if (!TYPES.includes(type)) type = /report|digest|write[- ]up/.test(text) ? 'REPORT_GENERATION' : /\b(select|choose|pick)\s+(?:a\s+|the\s+)?tool\b|\btool[- ]selection\b/.test(text) ? 'TOOL_SELECTION' : /\b(classify|categorize|classification)\b/.test(text) ? (/\b(file|document|pdf|docx|pptx|xlsx|spreadsheet|workbook)s?\b/.test(text) ? 'FILE_CLASSIFICATION' : 'INTENT_CLASSIFICATION') : (/summar|brief|tl;dr/.test(text) && /\b(analy[sz]e?|extract|inspect)\b/.test(text)) ? 'DOCUMENT_ANALYSIS' : /summar|brief|tl;dr/.test(text) ? 'SUMMARIZATION' : /document|pdf|docx|pptx|xlsx|spreadsheet|workbook/.test(text) ? 'DOCUMENT_ANALYSIS' : /plan|workflow/.test(text) ? 'AGENTIC_PLANNING' : /json|schema|structured/.test(text) ? 'STRUCTURED_OUTPUT' : /code|repository|bug/.test(text) ? 'CODE_ANALYSIS' : /complex|deep|analy[sz]e?|reason/.test(text) ? 'COMPLEX_REASONING' : 'LOCAL_REASONING';
  const complexity = input.complexity && ['LOW','MEDIUM','HIGH'].includes(input.complexity) ? input.complexity : (type === 'COMPLEX_REASONING' || type === 'AGENTIC_PLANNING' ? 'HIGH' : /\b(and|then|multiple|all files)\b/.test(text) ? 'MEDIUM' : 'LOW');
  return { ...input, taskType:type, complexity, requiredCapabilities: input.requiredCapabilities || [], expectedOutputFormat: input.expectedOutputFormat || (type === 'STRUCTURED_OUTPUT' ? 'json' : 'text'), cloudReasoningBeneficial: complexity === 'HIGH', localOnly: Boolean(input.localOnly) };
}
function state(id) { return health.get(id) || {}; }
function isAvailableByHealth(model) {
  const s = state(model.id);
  if (s.authFailed === true) return false;
  if (s.cooldownUntil && Date.now() < s.cooldownUntil) return false;
  return true;
}
function orderCandidates(eligible, taskType) {
  const preferred = preferences[taskType];
  const preferredModel = eligible.find((m) => m.id === preferred) || null;
  const fallbacks = eligible.filter((m) => m.id !== preferred && m.fallbackEligible !== false);
  return preferredModel ? [preferredModel, ...fallbacks] : fallbacks;
}
function getEligibleModels(task) { const t = classifyTask(task); const excluded = new Set(Array.isArray(t.excludedModelIds) ? t.excludedModelIds : []); const unavailable = new Set(['not_configured', 'provider_unavailable', 'unavailable', 'timeout', 'model_not_installed', 'rate_limited', 'authentication_failed']); return registry.getAllModels().filter(m => m.enabled && m.configuration.valid && !excluded.has(m.id) && !unavailable.has(m.availabilityStatus) && (!t.localOnly || m.provider === 'ollama') && (!m.supportedTaskTypes.length || m.supportedTaskTypes.includes(t.taskType)) && t.requiredCapabilities.every(capability => m.capabilities.includes(capability))).filter(isAvailableByHealth).sort((a,b) => (a.resourceTier ?? 99) - (b.resourceTier ?? 99)); }
function getRoutingDecision(task) { const t=classifyTask(task); const eligible=getEligibleModels(t); const ordered=orderCandidates(eligible, t.taskType); const preferred=preferences[t.taskType]; const selected=ordered[0]||null; const selectedVerified=Boolean(selected?.verified||selected?.generationVerified||state(selected?.id).generationVerified); return { taskId:t.taskId||crypto.randomUUID(), taskType:t.taskType, complexity:t.complexity, selectedModel:selected ? { id:selected.id, provider:selected.provider, name:selected.name } : null, alternatives:ordered.filter(m=>m.id!==selected?.id).map(m=>m.id), reason:selected ? (selected.id===preferred ? (selectedVerified?'preferred generation-verified model':'preferred eligible model; inference will verify availability') : 'preferred model unavailable or ineligible; selected eligible fallback'):'no eligible configured model', fallback:Boolean(selected && selected.id!==preferred), fallbackReason:selected && selected.id!==preferred?'preferred model unavailable or ineligible':null }; }
async function selectModel(task) { const d=getRoutingDecision(task); if (!d.selectedModel) throw Object.assign(new Error('No verified eligible model is available.'),{code:'NO_MODEL_AVAILABLE'}); recordDecision({ ...d, outcome: 'selected' }); return d; }
async function executeWithFallback(input, options={}) { const t=classifyTask(input), eligible=getEligibleModels(t), candidates=orderCandidates(eligible, t.taskType), max=Number(options.maxAttempts||3); let last; const attemptedModelIds=[]; const initialDecision=getRoutingDecision(t); for (const model of candidates.slice(0,max)) { attemptedModelIds.push(model.id); const result=await manager.generate(model.id, input.prompt || input.text || input.instruction, options); const s=state(model.id); if(result.success){ health.set(model.id,{...s,generationVerified:true,authFailed:false,cooldownUntil:null,lastSuccessfulGeneration:new Date().toISOString(),consecutiveFailures:0,availabilityStatus:'available',lastLatencyMs:result.latencyMs}); const decision={...initialDecision,selectedModel:{id:result.modelId||model.id,provider:result.provider||model.provider,name:result.modelName||model.name},attemptedModelIds:[...attemptedModelIds],fallback:attemptedModelIds.length>1,fallbackReason:attemptedModelIds.length>1?'earlier_candidate_failed':null,outcome:'succeeded'}; recordDecision(decision); return {...result,routing:decision,attemptedModelIds,fallback:decision.fallback,fallbackReason:decision.fallbackReason}; } last=result; const code=result.error?.code; if(code==='AUTHENTICATION_FAILED'){ health.set(model.id,{...s,generationVerified:false,authFailed:true,availabilityStatus:'authentication_failed',lastFailure:new Date().toISOString(),lastErrorCategory:code,consecutiveFailures:(s.consecutiveFailures||0)+1,cooldownUntil:null}); } else if(code==='RATE_LIMITED'){ const waitMs=parseRetryAfterMs(result.error?.details?.retryAfter, cooldownMs); health.set(model.id,{...s,availabilityStatus:'rate_limited',lastFailure:new Date().toISOString(),lastErrorCategory:code,consecutiveFailures:(s.consecutiveFailures||0)+1,cooldownUntil:Date.now()+waitMs}); } else { health.set(model.id,{...s,lastFailure:new Date().toISOString(),lastErrorCategory:code,consecutiveFailures:(s.consecutiveFailures||0)+1}); } }
 const failDecision={...initialDecision,attemptedModelIds:[...attemptedModelIds],fallback:attemptedModelIds.length>1,fallbackReason:last?.error?.code || 'ALL_MODELS_FAILED',outcome:'failed'}; recordDecision(failDecision); return {...last, routing:failDecision,attemptedModelIds, fallback:failDecision.fallback, fallbackReason:failDecision.fallbackReason, error:last?.error||{code:candidates.length?'ALL_MODELS_FAILED':'NO_MODEL_AVAILABLE',message:candidates.length?'No eligible model could execute the task.':'No verified eligible model is configured.'}}; }
async function refreshModelHealth(options={}) { const models=registry.getAllModels().filter(m=>m.enabled); return Promise.all(models.map(async m=>{ if(m.verified && (!options.force && state(m.id).lastCheckedAt && Date.now()-state(m.id).lastCheckedAt<Number(options.ttlMs||300000))) return m; const r=await manager.testModel(m.id,options); health.set(m.id,{...state(m.id),lastCheckedAt:Date.now(),availabilityStatus:r.success?'available':'unavailable',...(r.success?{authFailed:false,cooldownUntil:null}:r.error?.code==='AUTHENTICATION_FAILED'?{authFailed:true,generationVerified:false}:{})}); return registry.getModel(m.id); })); }
function getRouterStatus(){ return { models:registry.getAllModels().map(m=>({...m,health:state(m.id)})), decisions:decisions.slice(-MAX_DECISIONS), preferences }; }
function resetRouterState(){ health.clear(); decisions.length = 0; }
module.exports={ classifyTask,evaluateComplexity: t=>classifyTask(t).complexity,getEligibleModels,checkModelAvailability:id=>{const s=state(id);return {available:s.authFailed!==true && (!s.cooldownUntil||Date.now()>=s.cooldownUntil),...s};},selectModel,routeTask:selectModel,executeWithFallback,getRoutingDecision,refreshModelHealth,getRouterStatus,resetRouterState,preferences,parseRetryAfterMs };
