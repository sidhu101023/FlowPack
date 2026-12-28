const express = require('express');
const manager = require('../models/modelManager');
const router = express.Router();

router.get('/', async (_req, res, next) => { try { res.json({ ok: true, models: await manager.getAvailableModels() }); } catch (error) { next(error); } });
router.get('/:id', (req, res) => { const model = manager.getModel(req.params.id); return model ? res.json({ ok: true, model }) : res.status(404).json({ ok: false, error: { code: 'MODEL_NOT_FOUND', message: 'Model not found.' } }); });
router.post('/test-all', async (req, res, next) => { try { res.json({ ok: true, results: await manager.testAllModels(req.body || {}) }); } catch (error) { next(error); } });
router.post('/:id/test', async (req, res, next) => { try { const model = manager.getModel(req.params.id); if (!model) return res.status(404).json({ ok: false, error: { code: 'MODEL_NOT_FOUND', message: 'Model not found.' } }); const result = await manager.testModel(req.params.id, req.body || {}); return res.status(result.success ? 200 : 503).json({ ok: result.success, result }); } catch (error) { next(error); } });
router.post('/:id/generate', async (req, res, next) => {
  try {
    const model = manager.getModel(req.params.id); if (!model) return res.status(404).json({ ok: false, error: { code: 'MODEL_NOT_FOUND', message: 'Model not found.' } });
    const { prompt, temperature, maxTokens, timeoutMs } = req.body || {};
    if (typeof prompt !== 'string' || !prompt.trim()) return res.status(400).json({ ok: false, error: { code: 'INVALID_PROMPT', message: 'prompt is required.' } });
    if (prompt.length > 12000) return res.status(413).json({ ok: false, error: { code: 'INVALID_PROMPT', message: 'prompt must not exceed 12000 characters.' } });
    if (temperature !== undefined && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)) return res.status(400).json({ ok: false, error: { code: 'INVALID_OPTIONS', message: 'temperature must be between 0 and 2.' } });
    if (maxTokens !== undefined && (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 200000)) return res.status(400).json({ ok: false, error: { code: 'INVALID_OPTIONS', message: 'maxTokens must be an integer between 1 and 200000.' } });
    const result = await manager.generate(req.params.id, prompt, { temperature, maxTokens, timeoutMs });
    return res.status(result.success ? 200 : result.error.code === 'MODEL_NOT_CONFIGURED' ? 503 : 502).json({ ok: result.success, result });
  } catch (error) { return next(error); }
});
module.exports = router;
