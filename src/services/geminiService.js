'use strict';

const { HybridRouterClient } = require('../models/hybridRouterClient');

async function generateText(prompt) {
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('A non-empty prompt is required.');
  const client = new HybridRouterClient({ instruction: prompt });
  const result = await client.generateText(prompt, { taskType: 'LOCAL_REASONING', expectedOutputFormat: 'text' });
  if (!result.text) throw new Error('Hybrid Model Router returned an empty response.');
  return { text: result.text, model: result.modelId, provider: result.provider, routingDecision: result.routingDecision };
}

async function checkConnection() {
  const result = await generateText('Reply with exactly: FlowPack model router connection successful.');
  return { connected: true, model: result.model, provider: result.provider, message: result.text, routingDecision: result.routingDecision };
}

module.exports = { generateText, checkConnection };
