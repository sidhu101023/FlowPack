const { z } = require('zod');
const { UUID, PAGE, parse, owner, assertSafeMetadata, runQuery, assertClient } = require('./common');

const createSchema = z.object({ execution_id: UUID.nullable().optional(), action: z.string().trim().min(1).max(120), resource: z.string().trim().min(1).max(500), approval_status: z.enum(['not_required', 'pending', 'approved', 'denied', 'blocked']).nullable().optional(), metadata: z.record(z.string(), z.unknown()).default({}) }).strict();
async function appendAuditRecord(client, userId, input) {
  assertClient(client); const id = owner(userId); const value = parse(createSchema, input, 'Audit record'); assertSafeMetadata(value.metadata);
  const { data } = await runQuery(client.from('audit_logs').insert({ ...value, user_id: id }).select('*').single(), 'audit append'); return data;
}
async function listAuditRecords(client, userId, pagination = {}) {
  assertClient(client); const id = owner(userId); const { limit, offset } = parse(PAGE, pagination, 'Pagination');
  const { data } = await runQuery(client.from('audit_logs').select('id,user_id,execution_id,action,resource,approval_status,metadata,created_at').eq('user_id', id).order('created_at', { ascending: false }).range(offset, offset + limit - 1), 'audit list'); return data || [];
}
module.exports = { appendAuditRecord, listAuditRecords };
