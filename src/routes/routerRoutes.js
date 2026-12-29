const express = require('express');
const router = require('../models/hybridModelRouter');
const { requireSupabaseUser } = require('../persistence/authMiddleware');
const r = express.Router();
function loopbackOrAuthenticated(req, res, next) {
  const address = String(req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  const localDevelopment = process.env.APP_ENV !== 'production' && ['127.0.0.1', '::1', 'localhost'].includes(address);
  if (localDevelopment) return next();
  return requireSupabaseUser(req, res, next);
}
r.use(loopbackOrAuthenticated);
r.get('/status', (_q,res) => res.json({ ok:true, ...router.getRouterStatus() }));
r.get('/models', (_q,res) => res.json({ ok:true, models:router.getRouterStatus().models }));
r.get('/config', (_q,res) => res.json({ ok:true, preferences:router.preferences }));
r.post('/test', async (req,res,next) => { try { res.json({ok:true, result:await router.executeWithFallback(req.body || {}, {maxAttempts:1})}); } catch(e){next(e);} });
r.post('/health/refresh', async (req,res,next) => { try { res.json({ok:true, models:await router.refreshModelHealth({...(req.body||{}),force:true})}); } catch(e){next(e);} });
module.exports = r;
