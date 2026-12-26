const path = require('path');
const { semanticSimilarity } = require('./fileClassifier');

function scoreFolder(folder, expected, files) {
  const folderPath = folder.path.replace(/\\/g, '/');
  const nameScore = semanticSimilarity(folder.name, expected);
  const pathScore = semanticSimilarity(folderPath, expected);
  const descendants = files.filter((file) => file.path.replace(/\\/g, '/').startsWith(folderPath + '/'));
  const contentLabels = descendants.flatMap((file) => file.semanticLabels || []);
  const fileNameScore = descendants.reduce((best, file) => Math.max(best, semanticSimilarity(file.name, expected)), 0);
  const contentScore = contentLabels.reduce((best, label) => Math.max(best, semanticSimilarity(label, expected)), 0);
  const score = Math.min(0.99, Math.max(nameScore, pathScore * 0.92, fileNameScore * 0.72, contentScore * 0.7));
  const evidence = [];
  if (nameScore) evidence.push('folder name: ' + folder.name);
  if (pathScore > nameScore) evidence.push('nested folder path');
  if (fileNameScore > 0.5) evidence.push('file names');
  if (contentScore > 0.5) evidence.push('document classification');
  return { folder, score, evidence, descendants };
}

function mapExpectedFolders({ expectedFolders = [], folders = [], files = [], outputTarget = '' }) {
  const mappings = [], missing = [], ambiguous = [], matchedSourcePaths = new Set();
  const ambiguousSourcePaths = new Set();
  for (const expectedValue of expectedFolders) {
    const expected = typeof expectedValue === 'string' ? expectedValue : expectedValue?.name;
    if (!expected) continue;
    const candidates = folders.map((folder) => scoreFolder(folder, expected, files)).filter((item) => item.score >= 0.48).sort((a, b) => b.score - a.score);
    if (!candidates.length || candidates[0].score < 0.58) { missing.push({ expected, status: 'missing', reason: 'No folder or supporting file evidence met the mapping threshold.' }); continue; }
    const top = candidates[0], second = candidates[1];
    const conflict = top.descendants.some((file) => file.type === 'file' && file.format !== 'supported');
    const isAmbiguous = Boolean(second && second.score >= 0.58 && Math.abs(top.score - second.score) < 0.1);
    if (isAmbiguous) {
      const plausible = candidates.filter((item) => top.score - item.score < 0.1);
      plausible.forEach((item) => ambiguousSourcePaths.add(item.folder.path));
      ambiguous.push({ expected, candidates: plausible.map((item) => ({ sourcePath: item.folder.path, confidence: Number(item.score.toFixed(2)), evidence: item.evidence })), question: 'These discovered folders could represent ' + expected + ': ' + plausible.map((item) => item.folder.path).join(', ') + '. Should FlowPack include both, or use one?' });
      continue;
    }
    matchedSourcePaths.add(top.folder.path);
    const destinationPath = outputTarget ? path.posix.join(outputTarget.replace(/\\/g, '/'), expected) : expected;
    mappings.push({ sourcePath: top.folder.path, destinationPath, expected, confidence: Number(top.score.toFixed(2)), explanation: top.evidence.length ? 'Matched from ' + top.evidence.join(' and ') + '.' : 'Matched from workspace structure.', evidence: top.evidence, conflicts: conflict ? ['Contains unsupported files that will be preserved and skipped.'] : [], clarificationRequired: false });
  }
  const unexpected = folders.filter((folder) => {
    if (matchedSourcePaths.has(folder.path)) return false;
    if (ambiguousSourcePaths.has(folder.path)) return false;
    if (mappings.some((mapping) => mapping.sourcePath.startsWith(folder.path + '/'))) return false;
    if (folders.some((child) => child.path.startsWith(folder.path + '/') && (matchedSourcePaths.has(child.path) || ambiguousSourcePaths.has(child.path)))) return false;
    return true;
  }).map((folder) => ({ path: folder.path, name: folder.name, status: 'unexpected', warning: 'Not matched to an expected folder; it will be preserved.' }));
  return { mappings, missing, unexpected, ambiguous };
}

module.exports = { mapExpectedFolders, scoreFolder };
