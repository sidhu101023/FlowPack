const { z } = require('zod');
const { UUID, parse, owner, assertSafeMetadata, runQuery, assertClient } = require('./common');

const eventType = z.enum(['execution_started', 'planning_started', 'plan_created', 'approval_requested', 'approval_granted', 'step_started', 'step_completed', 'step_failed', 'retry_started', 'execution_paused', 'execution_resumed', 'execution_cancelled', 'execution_completed']);
const createSchema = z.object({ event_type: eventType, message: z.string().trim().min(1).max(1200), metadata: z.record(z.string(), z.unknown()).default({}) }).strict();

async function createEvent(client, userId, executionId, input) {
  assertClient(client); owner(userId); const parent = parse(UUID, executionId, 'Execution id'); const value = parse(createSchema, input, 'Execution event');
  assertSafeMetadata(value.metadata);
  const { data } = await runQuery(client.from('execution_events').insert({ ...value, execution_id: parent }).select('*').single(), 'execution event create'); return data;
}
async function listEvents(client, userId, executionId, limit = 100) {
  assertClient(client); owner(userId); const parent = parse(UUID, executionId, 'Execution id'); const page = Math.min(Math.max(Number(limit) || 100, 1), 200);
  const { data } = await runQuery(client.from('execution_events').select('*').eq('execution_id', parent).order('created_at', { ascending: true }).limit(page), 'execution event list'); return data || [];
}
module.exports = { createEvent, listEvents };
