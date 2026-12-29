/** Workflow planning adapter. Gemini is primary when configured; offline planning is explicit. */
const path = require('path');
const { HybridRouterClient } = require('./models/hybridRouterClient');

function getActivePlannerProvider() {
  if (String(process.env.PLANNER_MODE || '').toLowerCase() === 'offline') return { mode: 'offline', label: 'Offline Adaptive Planner (explicit)' };
  return { mode: 'hybrid-router', label: 'Hybrid Model Router' };
}

async function planFileOrganization({ workflow, files }) {
  const provider = getActivePlannerProvider();
  if (provider.mode === 'offline') return buildDeterministicPlan(workflow, files, provider.label);
  const prompt = `Plan file organization for ${workflow.name}. Return only JSON with summaryEn, summaryMr, mappings [{source,targetName,category}]. Use only the actual paths listed. Do not invent file contents. Files: ${JSON.stringify(files.map((file) => file.relPath))}`;
  const client = new HybridRouterClient({ instruction: prompt });
  const response = await client.aiRequestJson(prompt, { taskType: 'FILE_CLASSIFICATION' });
  if (!Array.isArray(response.mappings) || response.mappings.length !== files.length) throw Object.assign(new Error('Hybrid model returned an invalid workflow mapping; no offline plan was substituted.'), { code: 'INVALID_RESPONSE' });
  return { provider: client.lastDecision?.selectedModel?.name || provider.label, modelDecision: client.lastDecision, ...response };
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
