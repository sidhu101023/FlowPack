const { z } = require('zod');
const { UUID, parse, owner, assertSafeMetadata, runQuery, assertClient } = require('./common');

const createSchema = z.object({ step_number: z.number().int().nonnegative().max(10000), state_data: z.record(z.string(), z.unknown()) }).strict();
async function createSnapshot(client, userId, executionId, input) {
  assertClient(client); owner(userId); const parent = parse(UUID, executionId, 'Execution id'); const value = parse(createSchema, input, 'Execution snapshot');
  assertSafeMetadata(value.state_data);
  const { data } = await runQuery(client.from('execution_snapshots').insert({ ...value, execution_id: parent }).select('*').single(), 'execution snapshot create'); return data;
}
async function listSnapshots(client, userId, executionId, limit = 50) {
  assertClient(client); owner(userId); const parent = parse(UUID, executionId, 'Execution id'); const page = Math.min(Math.max(Number(limit) || 50, 1), 100);
  const { data } = await runQuery(client.from('execution_snapshots').select('id,execution_id,step_number,state_data,created_at').eq('execution_id', parent).order('created_at', { ascending: true }).limit(page), 'execution snapshot list'); return data || [];
}
module.exports = { createSnapshot, listSnapshots };
