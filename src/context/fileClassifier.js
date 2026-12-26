const path = require('path');

const SUPPORTED_FORMATS = new Set(['.pdf', '.docx', '.xlsx', '.xlsm', '.txt', '.md', '.csv', '.json', '.log']);
const UNSUPPORTED_KNOWN = new Set(['.doc', '.xls', '.ppt', '.pptx', '.odt', '.rtf', '.png', '.jpg', '.jpeg', '.zip']);
const semanticGroups = {
  Physics: ['physics', 'phys', 'phy', 'mechanics', 'electricity', 'circuit', 'motion', 'energy'],
  Chemistry: ['chemistry', 'chem', 'chemical', 'molecule', 'reaction'],
  Mathematics: ['mathematics', 'math', 'maths', 'mathematical', 'algebra', 'calculus'],
  Biology: ['biology', 'bio', 'life science', 'organism'],
  Word: ['word', 'docx', 'document', 'documents', 'notes', 'essay'],
  Spreadsheet: ['spreadsheet', 'excel', 'xlsx', 'workbook', 'marks', 'scores'],
  PDF: ['pdf', 'portable document']
};

function normalize(value) {
  return String(value || '').normalize('NFKD').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}
function matchesTerm(text, term) {
  const normalizedText = ` ${normalize(text)} `;
  const normalizedTerm = normalize(term);
  if (!normalizedTerm) return false;
  return normalizedText.includes(` ${normalizedTerm} `) || normalizedText.includes(normalizedTerm);
}
function semanticGroupsFor(text) {
  const matches = [];
  for (const [group, terms] of Object.entries(semanticGroups)) {
    const matchedTerms = terms.filter((term) => matchesTerm(text, term));
    if (matchedTerms.length) matches.push({ group, matchedTerms });
  }
  return matches;
}

function classifyFile(file, options = {}) {
  const extension = String(file.extension || path.extname(file.path || file.name || '')).toLowerCase();
  const format = SUPPORTED_FORMATS.has(extension) ? 'supported' : UNSUPPORTED_KNOWN.has(extension) ? 'unsupported' : 'unknown';
  const semanticText = [file.name, file.path, ...(options.ancestorNames || []), options.content || ''].join(' ');
  const semanticMatches = semanticGroupsFor(semanticText);
  const contentMatches = options.content ? semanticGroupsFor(options.content) : [];
  const distinct = [...new Set([...semanticMatches, ...contentMatches].map((item) => item.group))];
  const strongContent = contentMatches.filter((item) => item.matchedTerms.length > 0).map((item) => item.group);
  let confidence = format === 'supported' ? 0.68 : format === 'unsupported' ? 0.4 : 0.25;
  if (semanticMatches.length) confidence = Math.max(confidence, 0.72);
  if (strongContent.length) confidence = Math.max(confidence, 0.84);
  const type = extension === '.pdf' ? 'pdf' : ['.docx'].includes(extension) ? 'docx' : ['.xlsx', '.xlsm'].includes(extension) ? 'spreadsheet' : ['.txt', '.md', '.csv', '.json', '.log'].includes(extension) ? 'text' : 'other';
  return {
    ...file,
    format,
    documentType: type,
    semanticLabels: distinct,
    confidence,
    classificationEvidence: [...semanticMatches.map((entry) => `path/name:${entry.matchedTerms.join(',')}`), ...contentMatches.map((entry) => `content:${entry.matchedTerms.slice(0, 4).join(',')}`)]
  };
}

function semanticSimilarity(candidate, expected) {
  const candidateText = normalize(candidate);
  const expectedText = normalize(expected);
  if (!candidateText || !expectedText) return 0;
  if (candidateText === expectedText) return 1;
  const candidateGroups = semanticGroupsFor(candidateText).map((item) => item.group);
  const expectedGroups = semanticGroupsFor(expectedText).map((item) => item.group);
  if (candidateGroups.some((group) => expectedGroups.includes(group))) return 0.9;
  const left = new Set(candidateText.split(' ')); const right = new Set(expectedText.split(' '));
  const overlap = [...left].filter((token) => right.has(token)).length;
  const dice = (2 * overlap) / Math.max(left.size + right.size, 1);
  if (dice > 0) return Math.min(0.82, 0.5 + dice * 0.32);
  if (candidateText.length >= 3 && expectedText.length >= 3 && (candidateText.includes(expectedText) || expectedText.includes(candidateText))) return 0.7;
  return 0;
}

module.exports = { SUPPORTED_FORMATS, semanticGroups, normalize, semanticGroupsFor, semanticSimilarity, classifyFile };
