const fs = require('fs');
const path = require('path');
const { z } = require('zod');

const CONFIG_PATH = path.resolve(__dirname, '..', 'data', 'protected_resources.json');
const safeRelativeRule = z.string().trim().min(1).max(240)
  .refine((value) => !path.isAbsolute(value) && !/^[a-z]:/i.test(value) && !value.startsWith('\\') && !/(^|[\\/])\.\.([\\/]|$)/.test(value) && !/[<>:"|\0-\x1f]/.test(value), 'must be a safe relative path without traversal');
const safeExtension = z.string().trim().min(2).max(20).regex(/^\.[a-z0-9][a-z0-9._-]*$/i, 'must be a file extension beginning with a dot');
const safePattern = z.string().trim().min(1).max(120).regex(/^[a-z0-9*?._ -]+$/i, 'patterns may use only letters, numbers, spaces, dot, underscore, hyphen, * and ?');
const ProtectionConfigSchema = z.object({
  directories: z.array(safeRelativeRule).max(100).default([]),
  files: z.array(safeRelativeRule).max(200).default([]),
  extensions: z.array(safeExtension).max(100).default([]),
  filenamePatterns: z.array(safePattern).max(100).default([]),
  sensitivePatterns: z.array(safePattern).max(100).default([])
}).strict();

function normalizeConfig(input) {
  const parsed = ProtectionConfigSchema.safeParse(input || {});
  if (!parsed.success) {
    const error = new Error(`Protected-resource configuration is invalid: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`);
    error.code = 'PROTECTED_CONFIG_INVALID'; error.statusCode = 400; throw error;
  }
  const result = {};
  for (const [key, values] of Object.entries(parsed.data)) {
    const canonical = values.map((value) => key === 'extensions' ? value.toLowerCase() : value.replace(/\\/g, '/').replace(/^\.\//, ''));
    const unique = [...new Set(canonical.map((value) => value.toLowerCase()))];
    if (unique.length !== canonical.length) {
      const error = new Error(`Protected-resource configuration contains duplicate values in ${key}.`);
      error.code = 'PROTECTED_CONFIG_DUPLICATE'; error.statusCode = 400; throw error;
    }
    result[key] = canonical;
  }
  return result;
}

let activeConfig = Object.freeze({ directories: [], files: [], extensions: [], filenamePatterns: [], sensitivePatterns: [] });
if (fs.existsSync(CONFIG_PATH)) activeConfig = Object.freeze(normalizeConfig(JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))));

function getProtectedResourceConfig() { return structuredClone(activeConfig); }
function saveProtectedResourceConfig(input) {
  const next = normalizeConfig(input);
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  const temp = `${CONFIG_PATH}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(next, null, 2), { encoding: 'utf8', flag: 'wx' });
  try { fs.renameSync(temp, CONFIG_PATH); }
  catch (error) { if (fs.existsSync(temp)) fs.unlinkSync(temp); throw error; }
  activeConfig = Object.freeze(next);
  return getProtectedResourceConfig();
}
function replaceProtectedResourceConfigForTest(input) { activeConfig = Object.freeze(normalizeConfig(input)); return getProtectedResourceConfig(); }
function globMatches(pattern, value) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i').test(value);
}
function isAdditionalProtectedResource(candidatePath) {
  const resolved = path.resolve(candidatePath);
  const roots = [path.resolve(__dirname, '..', 'sandbox_demo'), path.resolve(__dirname, '..', process.env.WORKSPACE_ROOT || 'user_workspace')];
  let relative = null;
  for (const root of roots) {
    const candidate = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    const base = process.platform === 'win32' ? root.toLowerCase() : root;
    const rel = path.relative(base, candidate);
    if (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`)) { relative = rel.replace(/\\/g, '/'); break; }
  }
  if (relative === null) return null;
  const normalized = relative.toLowerCase();
  const baseName = path.basename(resolved);
  const config = activeConfig;
  const directory = config.directories.find((rule) => normalized === rule.toLowerCase() || normalized.startsWith(`${rule.toLowerCase()}/`));
  if (directory) return `BLOCKED: This resource is protected by the additional directory rule "${directory}".`;
  const file = config.files.find((rule) => normalized === rule.toLowerCase());
  if (file) return `BLOCKED: This resource is protected by the additional file rule "${file}".`;
  const extension = path.extname(baseName).toLowerCase();
  if (config.extensions.includes(extension)) return `BLOCKED: Files with the ${extension} extension are protected by local policy.`;
  const match = [...config.filenamePatterns, ...config.sensitivePatterns].find((pattern) => globMatches(pattern, baseName));
  return match ? `BLOCKED: This filename matches the additional protected pattern "${match}".` : null;
}

module.exports = { CONFIG_PATH, ProtectionConfigSchema, normalizeConfig, getProtectedResourceConfig, saveProtectedResourceConfig, replaceProtectedResourceConfigForTest, isAdditionalProtectedResource };
