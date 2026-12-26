const { z } = require('zod');
const { UUID, parse, owner, assertSafeMetadata, runQuery, assertClient, PersistenceError } = require('./common');

const stepStatus = z.enum(['pending', 'running', 'awaiting_approval', 'retrying', 'completed', 'failed', 'cancelled', 'blocked']);
const createSchema = z.object({ step_number: z.number().int().positive().max(10000), tool_name: z.string().trim().min(1).max(120), tool_arguments: z.record(z.string(), z.unknown()).default({}), status: z.literal('pending').default('pending'), result_summary: z.string().max(1000).nullable().optional(), error_message: z.string().max(1000).nullable().optional(), attempt_count: z.number().int().min(0).max(100).default(0), started_at: z.string().datetime().nullable().optional(), completed_at: z.string().datetime().nullable().optional() }).strict();
const updateSchema = z.object({ status: stepStatus.optional(), result_summary: z.string().max(1000).nullable().optional(), error_message: z.string().max(1000).nullable().optional(), attempt_count: z.number().int().min(0).max(100).optional(), started_at: z.string().datetime().nullable().optional(), completed_at: z.string().datetime().nullable().optional() }).strict().refine((value) => Object.keys(value).length > 0);

async function createStep(client, userId, executionId, input) {
  assertClient(client); owner(userId); const parent = parse(UUID, executionId, 'Execution id'), value = parse(createSchema, input, 'Execution step');
  assertSafeMetadata(value.tool_arguments);
  const { data } = await runQuery(client.from('execution_steps').insert({ ...value, execution_id: parent }).select('*').single(), 'execution step create'); return data;
}
async function listSteps(client, userId, executionId, limit = 100) {
  assertClient(client); owner(userId); const parent = parse(UUID, executionId, 'Execution id'); const page = Math.min(Math.max(Number(limit) || 100, 1), 100);
  const { data } = await runQuery(client.from('execution_steps').select('*').eq('execution_id', parent).order('step_number', { ascending: true }).limit(page), 'execution step list'); return data || [];
}
async function updateStep(client, userId, executionId, stepId, input) {
  assertClient(client); owner(userId); const parent = parse(UUID, executionId, 'Execution id'), key = parse(UUID, stepId, 'Step id'); const value = parse(updateSchema, input, 'Execution step update');
  if (value.result_summary !== undefined) assertSafeMetadata({ result_summary: value.result_summary });
  const { data } = await runQuery(client.from('execution_steps').update(value).eq('execution_id', parent).eq('id', key).select('*').maybeSingle(), 'execution step update');
  if (!data) throw new PersistenceError('Execution step not found.', 404, 'NOT_FOUND'); return data;
}
module.exports = { createStep, listSteps, updateStep };
