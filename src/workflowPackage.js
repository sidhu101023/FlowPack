const crypto = require('crypto');
const JSZip = require('jszip');

const FORMAT = 'flowpack.workflow';
const FORMAT_VERSION = 1;
const MAX_PACKAGE_BYTES = 2 * 1024 * 1024;
const SECRET_FIELD = /(?:api[_-]?key|password|passwd|token|secret|authorization|credential|private)/i;

function canonicalJson(value) { return JSON.stringify(value); }

function stripSecrets(value) {
  if (Array.isArray(value)) return value.map(stripSecrets);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !SECRET_FIELD.test(key) && key !== 'importedAt').map(([key, item]) => [key, stripSecrets(item)]));
}

function sha256(value) { return crypto.createHash('sha256').update(value).digest('hex'); }

async function createPackage(workflow) {
  const definition = stripSecrets(workflow);
  const definitionBytes = canonicalJson(definition);
  const manifest = {
    format: FORMAT,
    formatVersion: FORMAT_VERSION,
    packageVersion: '1.0.0',
    workflowId: definition.id,
    workflowVersion: String(definition.version || '1.0'),
    createdAt: new Date().toISOString(),
    compatibility: { flowpack: '>=1.0.0', executionModel: 'registered-agent-tools-v1' },
    dependencies: [],
    environmentRequirements: [],
    environmentAdaptation: 'Sandbox-relative permissions are validated against the importing Local Agent.',
    files: { 'workflow.json': { sha256: sha256(definitionBytes), size: Buffer.byteLength(definitionBytes) } }
  };
  const zip = new JSZip();
  zip.file('manifest.json', JSON.stringify(manifest, null, 2));
  zip.file('workflow.json', JSON.stringify(definition, null, 2));
  return { manifest, bytes: await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } }) };
}

async function parsePackage(input, fileName = '') {
  if (!Buffer.isBuffer(input) || input.length === 0 || input.length > MAX_PACKAGE_BYTES) throw new Error('Package must be non-empty and no larger than 2 MB.');
  const jsonName = /\.json$/i.test(fileName);
  if (jsonName) {
    let workflow;
    try { workflow = JSON.parse(input.toString('utf8')); } catch { throw new Error('Workflow JSON is malformed.'); }
    return { legacy: true, workflow, manifest: null };
  }
  if (!/\.flowpack$/i.test(fileName)) throw new Error('Choose a .flowpack package or a legacy .json workflow package.');
  let zip;
  try { zip = await JSZip.loadAsync(input, { checkCRC32: true }); } catch { throw new Error('Package archive is invalid or corrupted.'); }
  const names = Object.keys(zip.files);
  if (names.some((name) => zip.files[name].dir || name.includes('..') || name.includes('/') || name.includes('\\')) || names.length !== 2 || !names.includes('manifest.json') || !names.includes('workflow.json')) throw new Error('Package contains unsupported or unsafe paths.');
  for (const name of names) if (zip.files[name]._data?.uncompressedSize > MAX_PACKAGE_BYTES) throw new Error('Package entry exceeds the 2 MB limit.');
  let manifest, workflow;
  try {
    manifest = JSON.parse(await zip.file('manifest.json').async('string'));
    workflow = JSON.parse(await zip.file('workflow.json').async('string'));
  } catch { throw new Error('Package manifest or workflow definition is malformed.'); }
  if (manifest?.format !== FORMAT || manifest.formatVersion !== FORMAT_VERSION || manifest.packageVersion !== '1.0.0') throw new Error('Unsupported FlowPack package manifest version.');
  if (!manifest.compatibility || manifest.compatibility.flowpack !== '>=1.0.0' || manifest.compatibility.executionModel !== 'registered-agent-tools-v1') throw new Error('Package execution compatibility is unsupported.');
  if (!Array.isArray(manifest.environmentRequirements) || manifest.environmentRequirements.length > 50 || manifest.environmentRequirements.some((item) => typeof item !== 'string' || item.length > 200) || typeof manifest.environmentAdaptation !== 'string' || manifest.environmentAdaptation.length > 500) throw new Error('Package environment requirements are invalid.');
  const bytes = canonicalJson(workflow);
  const expected = manifest.files?.['workflow.json']?.sha256;
  if (!/^[a-f0-9]{64}$/.test(expected || '') || sha256(bytes) !== expected || manifest.files['workflow.json'].size !== Buffer.byteLength(bytes)) throw new Error('Workflow integrity checksum does not match.');
  if (manifest.workflowId !== workflow?.id || String(manifest.workflowVersion) !== String(workflow?.version)) throw new Error('Manifest workflow identity does not match its definition.');
  if (!Array.isArray(manifest.dependencies) || manifest.dependencies.length > 0) throw new Error('This Local Agent does not support package-supplied dependencies.');
  return { legacy: false, workflow, manifest };
}

module.exports = { FORMAT, FORMAT_VERSION, MAX_PACKAGE_BYTES, createPackage, parsePackage };
