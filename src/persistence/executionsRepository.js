const { z } = require('zod');
const { UUID, PAGE, STATUS, parse, owner, safeTargetPath, runQuery, assertClient, PersistenceError } = require('./common');

const createSchema = z.object({ workflow_id: UUID.nullable().optional(), status: z.literal('pending').default('pending'), target_path: z.string().nullable().optional(), user_instruction: z.string().trim().min(1).max(4000), started_at: z.string().datetime().optional() }).strict();
const updateSchema = z.object({ status: STATUS, completed_at: z.string().datetime().nullable().optional(), error_message: z.string().max(2000).nullable().optional() }).strict();
const transitions = { pending: ['planning', 'cancelled', 'failed'], planning: ['awaiting_approval', 'running', 'failed', 'cancelled'], awaiting_approval: ['running', 'cancelled', 'failed'], running: ['awaiting_approval', 'paused', 'retrying', 'completed', 'failed', 'cancelled'], paused: ['running', 'cancelled', 'failed'], retrying: ['running', 'failed', 'cancelled'], completed: [], failed: [], cancelled: [] };

async function createExecution(client, userId, input) {
  assertClient(client); const id = owner(userId); const value = parse(createSchema, input, 'Execution');
  const { data } = await runQuery(client.from('executions').insert({ ...value, target_path: safeTargetPath(value.target_path), user_id: id }).select('*').single(), 'execution create');
  return data;
}
async function listExecutions(client, userId, pagination = {}, status = undefined) {
  assertClient(client); const id = owner(userId); const page = parse(PAGE, pagination, 'Pagination');
  const filterStatus = status === undefined ? null : parse(STATUS, status, 'Execution status');
  let query = client.from('executions').select('id,user_id,workflow_id,status,target_path,user_instruction,started_at,completed_at,error_message,created_at,updated_at').eq('user_id', id).order('created_at', { ascending: false }).range(page.offset, page.offset + page.limit - 1);
  if (filterStatus) query = query.eq('status', filterStatus);
  const { data } = await runQuery(query, 'execution list'); return data || [];
}
async function getExecution(client, userId, executionId) {
  assertClient(client); const id = owner(userId); const key = parse(UUID, executionId, 'Execution id');
  const { data } = await runQuery(client.from('executions').select('*').eq('user_id', id).eq('id', key).maybeSingle(), 'execution lookup'); return data;
}
async function updateExecution(client, userId, executionId, input) {
  assertClient(client); const id = owner(userId); const key = parse(UUID, executionId, 'Execution id'); const value = parse(updateSchema, input, 'Execution update');
  const current = await getExecution(client, id, key);
  if (!current) throw new PersistenceError('Execution not found.', 404, 'NOT_FOUND');
  if (current.status !== value.status && !transitions[current.status]?.includes(value.status)) throw new PersistenceError(`Execution cannot transition from ${current.status} to ${value.status}.`, 409, 'INVALID_STATUS_TRANSITION');
  const { data } = await runQuery(client.from('executions').update(value).eq('user_id', id).eq('id', key).eq('status', current.status).select('*').maybeSingle(), 'execution update');
  if (!data) throw new PersistenceError('Execution changed concurrently. Refresh and retry.', 409, 'CONCURRENT_UPDATE'); return data;
}
module.exports = { transitions, createExecution, listExecutions, getExecution, updateExecution };
