const { z } = require('zod');
const { UUID, PAGE, parse, owner, runQuery, assertClient, PersistenceError } = require('./common');

const definition = z.record(z.string(), z.unknown());
const createSchema = z.object({ name: z.string().trim().min(1).max(160), description: z.string().max(4000).nullable().optional(), workflow_definition: definition }).strict();
const updateSchema = z.object({ name: z.string().trim().min(1).max(160).optional(), description: z.string().max(4000).nullable().optional(), workflow_definition: definition.optional() }).strict().refine((value) => Object.keys(value).length > 0);

async function listWorkflows(client, userId, pagination = {}) {
  assertClient(client); const id = owner(userId); const { limit, offset } = parse(PAGE, pagination, 'Pagination');
  const { data } = await runQuery(client.from('workflows').select('id,user_id,name,description,workflow_definition,created_at,updated_at').eq('user_id', id).order('updated_at', { ascending: false }).range(offset, offset + limit - 1), 'workflow list');
  return data || [];
}
async function getWorkflow(client, userId, workflowId) {
  assertClient(client); const id = owner(userId); const key = parse(UUID, workflowId, 'Workflow id');
  const { data } = await runQuery(client.from('workflows').select('*').eq('user_id', id).eq('id', key).maybeSingle(), 'workflow lookup');
  if (!data) throw new PersistenceError('Workflow not found.', 404, 'NOT_FOUND');
  return data;
}
async function createWorkflow(client, userId, input) {
  assertClient(client); const id = owner(userId); const value = parse(createSchema, input, 'Workflow');
  const { data } = await runQuery(client.from('workflows').insert({ ...value, user_id: id }).select('*').single(), 'workflow create');
  return data;
}
async function updateWorkflow(client, userId, workflowId, input) {
  assertClient(client); const id = owner(userId); const key = parse(UUID, workflowId, 'Workflow id'); const value = parse(updateSchema, input, 'Workflow update');
  const { data } = await runQuery(client.from('workflows').update(value).eq('user_id', id).eq('id', key).select('*').maybeSingle(), 'workflow update');
  if (!data) throw new PersistenceError('Workflow not found.', 404, 'NOT_FOUND'); return data;
}
async function deleteWorkflow(client, userId, workflowId) {
  assertClient(client); const id = owner(userId); const key = parse(UUID, workflowId, 'Workflow id');
  const { data } = await runQuery(client.from('workflows').delete().eq('user_id', id).eq('id', key).select('id').maybeSingle(), 'workflow delete');
  if (!data) throw new PersistenceError('Workflow not found.', 404, 'NOT_FOUND'); return { deleted: true, id: data.id };
}
module.exports = { listWorkflows, getWorkflow, createWorkflow, updateWorkflow, deleteWorkflow };
