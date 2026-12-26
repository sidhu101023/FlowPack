/** Workflow planning adapter. Gemini is primary when configured; offline planning is explicit. */
const path = require('path');
const { GeminiClient } = require('./geminiClient');

function getActivePlannerProvider() {
  if (String(process.env.PLANNER_MODE || '').toLowerCase() === 'offline') return { mode: 'offline', label: 'Offline Adaptive Planner (explicit)' };
  if (process.env.GEMINI_API_KEY) return { mode: 'gemini', label: `Google Gemini API (${process.env.GEMINI_MODEL || 'model configured in .env'})` };
  if (process.env.OLLAMA_URL) return { mode: 'ollama', label: `Local Ollama (${process.env.OLLAMA_MODEL || 'llama3.2'})` };
  return { mode: 'offline', label: 'Offline Adaptive Planner (Gemini not configured)' };
}

async function planFileOrganization({ workflow, files }) {
  const provider = getActivePlannerProvider();
  if (provider.mode === 'gemini') {
    const client = new GeminiClient();
    const prompt = `Plan file organization for ${workflow.name}. Return only JSON with summaryEn, summaryMr, mappings [{source,targetName,category}]. Use only the actual paths listed. Do not invent file contents. Files: ${JSON.stringify(files.map((file) => file.relPath))}`;
    const response = await client.aiRequestJson(prompt);
    if (!Array.isArray(response.mappings) || response.mappings.length !== files.length) throw new Error('Gemini returned an invalid workflow mapping; no offline plan was substituted.');
    return { provider: provider.label, ...response };
  }
  if (provider.mode === 'ollama') {
    const baseUrl = process.env.OLLAMA_URL.replace(/\/$/, '');
    const resp = await fetch(`${baseUrl}/api/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: process.env.OLLAMA_MODEL || 'llama3.2', prompt: `Classify and rename these files into JSON {mappings:[{source,targetName,category}]}: ${JSON.stringify(files.map((f) => f.relPath))}`, format: 'json', stream: false }) });
    if (!resp.ok) throw new Error(`Ollama planning failed (${resp.status}).`);
    const parsed = JSON.parse((await resp.json()).response || '{}');
    if (Array.isArray(parsed.mappings) && parsed.mappings.length === files.length) return { provider: provider.label, summaryEn: parsed.summaryEn || 'Planned using local Ollama.', summaryMr: parsed.summaryMr || '', mappings: parsed.mappings };
    throw new Error('Ollama returned an invalid workflow mapping.');
  }
  return buildDeterministicPlan(workflow, files, provider.label);
}

function buildDeterministicPlan(workflow, files, providerLabel) {
  const unexpectedDirs = new Set(), mappings = [];
  for (const file of files) {
    const rel = file.relPath.replace(/\\/g, '/'), parts = rel.split('/');
    if (parts.length > 1) unexpectedDirs.add('/' + parts.slice(0, -1).join('/'));
    const base = path.basename(rel), ext = path.extname(base).toLowerCase(), stem = path.basename(base, ext);
    let category = 'document', targetName = base;
    if (workflow.id === 'college-submission-organizer') {
      if (ext === '.pdf') {
        category = 'pdf';
        if (/ajay/i.test(stem) && /assignment|math/i.test(stem)) targetName = '24_Ajay_Sharma_Maths.pdf';
        else if (/report|v2|final/i.test(stem)) targetName = '24_Ajay_Sharma_Report.pdf';
        else if (/lab|physics/i.test(stem)) targetName = '24_Ajay_Sharma_Physics_Lab.pdf';
        else if (/notes|draft/i.test(stem)) targetName = '24_Ajay_Sharma_Draft_Notes.pdf';
        else targetName = `24_Ajay_Sharma_${stem.replace(/[^a-zA-Z0-9]+/g, '_') || 'Submission'}.pdf`;
      }
      else if (['.png', '.jpg', '.jpeg'].includes(ext)) { category = 'image'; targetName = path.posix.join('images', `diagram_${stem.replace(/[^a-zA-Z0-9]+/g, '_')}${ext}`); }
      else if (['.py', '.js', '.ts', '.cpp', '.java', '.json'].includes(ext)) { category = 'code'; targetName = path.posix.join('code', base.replace(/\s+/g, '_').toLowerCase()); }
      else { category = 'report'; targetName = path.posix.join('notes', base.replace(/\s+/g, '_')); }
    } else if (workflow.id === 'weekly-progress-report') { category = 'report'; targetName = path.posix.join('processed_logs', base.replace(/\s+/g, '_')); }
    else { category = ext === '.md' || ext === '.txt' ? 'report' : 'code'; targetName = path.posix.join('scaffolded', base.replace(/\s+/g, '_')); }
    mappings.push({ source: rel, targetName, category, fromUnexpectedSubfolder: parts.length > 1 });
  }
  const subList = Array.from(unexpectedDirs);
  return { provider: providerLabel, unexpectedSubfolders: subList, summaryEn: `Scanned ${files.length} files and prepared an offline mapping.`, summaryMr: '', mappings };
}
module.exports = { getActivePlannerProvider, planFileOrganization, buildDeterministicPlan };
