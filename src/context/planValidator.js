const fs = require('fs');
const { resolveDeclaredPath, checkPathPermission } = require('../sandboxGuard');
const { detectInputChanges } = require('./contextManager');

const SOURCE_FILE_TOOLS = new Set(['get_file_metadata', 'read_file', 'read_text_file', 'read_document', 'rename_file', 'move_file', 'copy_file', 'delete_file']);
function sourcePathsFor(name, args) {
  if (SOURCE_FILE_TOOLS.has(name)) return [args?.source || args?.path].filter(Boolean);
  if (name === 'organize_files') return (args?.operations || []).map((operation) => operation.source).filter(Boolean);
  return [];
}

async function validateContextToolCall(task, name, args) {
  const grants = task.grants || {};
  const canonical = (value) => { const absolute = resolveDeclaredPath(value); return absolute ? absolute.toLowerCase() : String(value).replace(/\\/g, '/').toLowerCase(); };
  const files = new Set((task.contextSnapshot?.files || []).map((file) => canonical(file.path)));
  const generated = new Set((task.generatedPaths || []).map(canonical));
  const sourcePaths = sourcePathsFor(name, args);
  if ((name === 'list_files' || name === 'search_files') && args?.path) sourcePaths.push(args.path);
  const actionByTool = { create_folder: 'create', move_file: 'move', rename_file: 'rename', copy_file: 'copy', delete_file: 'delete', generate_report: 'generate_document', create_spreadsheet: 'generate_document', organize_files: 'move', drive_download_file: 'write' };
  const actionPermission = actionByTool[name];
  const missingFromSnapshot = [];
  for (const source of sourcePaths) {
    const allowed = checkPathPermission('READ', source, grants);
    if (!allowed.allowed) return { allowed: false, code: 'PERMISSION_DENIED', message: allowed.reasonEn || 'Source is outside the installed READ grant.' };
    const absolute = resolveDeclaredPath(source);
    const exists = absolute && fs.existsSync(absolute);
    if (exists && !files.has(canonical(source)) && !generated.has(canonical(source)) && !['list_files', 'search_files'].includes(name)) missingFromSnapshot.push(source);
  }
  if (missingFromSnapshot.length) return { allowed: false, code: 'CONTEXT_STALE', message: 'An existing source was not in the latest workspace snapshot. Refreshing context before continuing.', changedPaths: missingFromSnapshot };
  const changes = await detectInputChanges(task, sourcePaths.filter((source) => files.has(canonical(source))));
  if (changes.length) return { allowed: false, code: 'CONTEXT_STALE', message: 'A source changed after workspace discovery. The plan must be refreshed before this operation.', changedPaths: changes.map((change) => change.path), changes };
  if (name === 'create_folder' || name === 'generate_report' || name === 'create_spreadsheet') {
    const destination = args?.path;
    if (destination) { const permission = checkPathPermission('WRITE', destination, grants, { allowExistingDir: true, actionPermission }); if (!permission.allowed && !permission.requiresApproval) return { allowed: false, code: 'PERMISSION_DENIED', message: permission.reasonEn || 'Destination is outside the installed WRITE grant.' }; }
  }
  if (['move_file', 'rename_file', 'copy_file', 'drive_download_file'].includes(name)) {
    const permission = checkPathPermission('WRITE', args.destination, grants, { allowExistingDir: true, actionPermission });
    if (!permission.allowed && !permission.requiresApproval) return { allowed: false, code: 'PERMISSION_DENIED', message: permission.reasonEn || 'Destination is outside the installed WRITE grant.' };
  }
  if (name === 'organize_files') {
    for (const operation of args?.operations || []) {
      const permission = checkPathPermission('WRITE', operation.destination, grants, { allowExistingDir: true, actionPermission });
      if (!permission.allowed && !permission.requiresApproval) return { allowed: false, code: 'PERMISSION_DENIED', message: permission.reasonEn || 'A batch destination is outside the installed WRITE grant.' };
    }
  }
  return { allowed: true };
}

module.exports = { SOURCE_FILE_TOOLS, sourcePathsFor, validateContextToolCall };
