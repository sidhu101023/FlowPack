const { z } = require('zod');
const { parse, owner, runQuery, assertClient, PersistenceError } = require('./common');

const updateSchema = z.object({ full_name: z.string().trim().min(1).max(160).nullable().optional() }).strict().refine((value) => Object.keys(value).length > 0);

async function getProfile(client, userId) {
  assertClient(client); const id = owner(userId);
  const { data } = await runQuery(client.from('profiles').select('id,full_name,email,created_at,updated_at').eq('id', id).maybeSingle(), 'profile lookup');
  if (!data) throw new PersistenceError('Profile not found.', 404, 'NOT_FOUND');
  return data;
}
async function updateProfile(client, userId, input) {
  assertClient(client); const id = owner(userId); const values = parse(updateSchema, input, 'Profile');
  const { data } = await runQuery(client.from('profiles').update(values).eq('id', id).select('id,full_name,email,created_at,updated_at').single(), 'profile update');
  if (!data) throw new PersistenceError('Profile not found.', 404, 'NOT_FOUND');
  return data;
}
module.exports = { getProfile, updateProfile };
