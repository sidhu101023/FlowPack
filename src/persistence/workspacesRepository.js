const { z } = require('zod');
const { UUID, PAGE, parse, owner, assertSafeMetadata, runQuery, assertClient, PersistenceError } = require('./common');

const createSchema = z.object({ workspace_name: z.string().trim().min(1).max(120), workspace_identifier: z.string().trim().min(1).max(160).regex(/^[a-zA-Z0-9_-]+$/), permissions: z.record(z.string(), z.unknown()).default({}) }).strict();
const updateSchema = z.object({ workspace_name: z.string().trim().min(1).max(120).optional(), permissions: z.record(z.string(), z.unknown()).optional() }).strict().refine((value) => Object.keys(value).length > 0);
async function getWorkspace(client, userId, workspaceId) {
  assertClient(client); const id = owner(userId); const key = parse(UUID, workspaceId, 'Workspace id');
  const { data } = await runQuery(client.from('user_workspaces').select('id,user_id,workspace_name,workspace_identifier,permissions,created_at,updated_at').eq('user_id', id).eq('id', key).maybeSingle(), 'workspace lookup'); return data;
}
async function createWorkspace(client, userId, input) {
  assertClient(client); const id = owner(userId); const value = parse(createSchema, input, 'Workspace'); assertSafeMetadata(value.permissions);
  const { data } = await runQuery(client.from('user_workspaces').insert({ ...value, user_id: id }).select('id,user_id,workspace_name,workspace_identifier,permissions,created_at,updated_at').single(), 'workspace create'); return data;
}
async function listWorkspaces(client, userId, pagination = {}) {
  assertClient(client); const id = owner(userId); const { limit, offset } = parse(PAGE, pagination, 'Pagination');
  const { data } = await runQuery(client.from('user_workspaces').select('id,user_id,workspace_name,workspace_identifier,permissions,created_at,updated_at').eq('user_id', id).order('updated_at', { ascending: false }).range(offset, offset + limit - 1), 'workspace list'); return data || [];
}
async function updateWorkspace(client, userId, workspaceId, input) {
  assertClient(client); const id = owner(userId); const key = parse(UUID, workspaceId, 'Workspace id'); const value = parse(updateSchema, input, 'Workspace update'); if (value.permissions) assertSafeMetadata(value.permissions);
  const { data } = await runQuery(client.from('user_workspaces').update(value).eq('user_id', id).eq('id', key).select('id,user_id,workspace_name,workspace_identifier,permissions,created_at,updated_at').maybeSingle(), 'workspace update');
  if (!data) throw new PersistenceError('Workspace not found.', 404, 'NOT_FOUND'); return data;
}
async function deleteWorkspace(client, userId, workspaceId) {
  assertClient(client); const id = owner(userId); const key = parse(UUID, workspaceId, 'Workspace id');
  const { data } = await runQuery(client.from('user_workspaces').delete().eq('user_id', id).eq('id', key).select('id').maybeSingle(), 'workspace delete');
  if (!data) throw new PersistenceError('Workspace not found.', 404, 'NOT_FOUND'); return { deleted: true, id: data.id };
}
module.exports = { getWorkspace, createWorkspace, listWorkspaces, updateWorkspace, deleteWorkspace };
