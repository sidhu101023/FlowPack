const path = require('path');

const SUPPORTED_FORMATS = new Set([
  '.pdf', '.docx', '.xlsx', '.xlsm', '.pptx',
  '.txt', '.md', '.csv', '.json', '.log',
  '.py', '.c', '.h'
]);

const UNSUPPORTED_KNOWN = new Set([
  '.doc', '.xls', '.ppt', '.odt', '.rtf',
  '.png', '.jpg', '.jpeg', '.gif', '.bmp',
  '.zip', '.rar', '.7z', '.exe', '.dll', '.bin'
]);

const COLLEGE_SUBJECTS = Object.freeze([
  'Python',
  'C Programming',
  'COA',
  'Excel',
  'Mathematics',
  'Physics',
  'Chemistry',
  'Biology',
  'General Notes',
  'Unknown / Needs Review'
]);

const GENERIC_FOLDER_NAMES = new Set([
  'random', 'working', 'input', 'inputs', 'data', 'dummy_data', 'sandbox_demo',
  'college_unorganized_data', 'documents', 'files', 'misc', 'temp', 'downloads', 'desktop'
]);

const semanticGroups = {
  Python: ['python', 'pytest', 'pandas', 'numpy', 'matplotlib', 'flask', 'django', 'list comprehension', 'dictionary', 'tuple'],
  'C Programming': ['c programming', 'c language', 'stdio', 'stdlib', 'printf', 'scanf', 'malloc', 'calloc', 'pointer', 'pointers', 'typedef', 'struct', 'header file'],
  COA: ['coa', 'computer organization', 'computer architecture', 'alu', 'control unit', 'instruction cycle', 'fetch decode execute', 'pipeline', 'pipelining', 'cache memory', 'cache hit', 'addressing mode', 'risc', 'cisc', 'von neumann', 'harvard architecture', 'microarchitecture', 'datapath', 'flip flop', 'multiplexer', 'virtual memory', 'memory hierarchy', 'dma', 'registers', 'assembly'],
  Excel: ['excel', 'spreadsheet', 'xlsx', 'xlsm', 'workbook', 'worksheet', 'vlookup', 'xlookup', 'hlookup', 'pivot table', 'pivottable', 'sumif', 'countif', 'conditional formatting', 'vba', 'macro', 'marks', 'scores'],
  Physics: ['physics', 'phys', 'phy', 'mechanics', 'electricity', 'kinematics', 'thermodynamics', 'entropy', 'optics', 'refraction', 'quantum', 'momentum', 'velocity', 'acceleration', 'electromagnetism', 'voltage', 'resistance', 'newton', 'circuit', 'motion', 'energy', 'force'],
  Chemistry: ['chemistry', 'chem', 'chemical', 'molecule', 'molecular', 'reaction', 'stoichiometry', 'titration', 'covalent', 'ionic', 'periodic table', 'hydrocarbon', 'catalyst', 'atomic', 'valence'],
  Mathematics: ['mathematics', 'math', 'maths', 'mathematical', 'algebra', 'calculus', 'derivative', 'integral', 'matrix', 'matrices', 'eigenvalue', 'eigenvector', 'probability', 'statistics', 'trigonometry', 'differential equation', 'polynomial', 'theorem', 'logarithm'],
  Biology: ['biology', 'bio', 'life science', 'organism', 'mitosis', 'meiosis', 'dna', 'rna', 'genetics', 'photosynthesis', 'respiration', 'enzyme', 'ecosystem', 'taxonomy', 'anatomy', 'botany', 'zoology'],
  'General Notes': ['general notes', 'lecture notes', 'study guide', 'syllabus', 'timetable', 'meeting notes', 'agenda', 'summary notes', 'homework', 'assignment'],
  Word: ['word', 'docx', 'document', 'documents', 'notes', 'essay'],
  Spreadsheet: ['spreadsheet', 'excel', 'xlsx', 'xlsm', 'workbook', 'marks', 'scores'],
  PDF: ['pdf', 'portable document']
};

const SUBJECT_RULES = {
  Python: {
    extensions: ['.py'],
    filenameRegexes: [/\bpython\b/i, /(?:^|[\s_-])py(?:$|[\s_-]|assi|assignment|lab|notes|project|script|hw|test|\d+)/i],
    strongContent: ['python', 'pandas', 'numpy', 'matplotlib', 'pytest', 'django', 'flask', 'list comprehension', 'dictionary', 'tuple', 'pip install', 'virtualenv', 'venv', 'jupyter', 'anaconda', 'py_'],
    weakContent: ['def', 'import', 'elif', 'lambda', 'self', 'append', 'docstring', 'exception', 'iterable', 'dataframe'],
    rawPatterns: [
      { label: 'def()', regex: /\bdef\s+[A-Za-z_]\w*\s*\([^)]*\)\s*:/ },
      { label: 'py-import', regex: /^(?:import\s+[A-Za-z_][\w.]*|from\s+[A-Za-z_][\w.]*\s+import\s+)/m },
      { label: 'dunder-main', regex: /__name__\s*==\s*['"]__main__['"]/ },
      { label: 'elif-colon', regex: /\belif\b[^:\n]*:/ }
    ]
  },
  'C Programming': {
    extensions: ['.c', '.h'],
    filenameRegexes: [
      /\bc[\s_-]*(?:programming|language|lang|prog|code|notes|chapter|lab)\b/i,
      /(?:^|[\s_-])c(?:$|[\s_-]|\d+)/i,
      /(?:lab|chapter|ch|assign|assignment|prog|notes)[\s_-]*c\b/i
    ],
    strongContent: ['c programming', 'c language', 'stdio', 'stdlib', 'conio', 'printf', 'scanf', 'malloc', 'calloc', 'realloc', 'sizeof', 'pointer', 'pointers', 'typedef', 'header file', 'gcc', 'segmentation fault', 'linked list in c', 'preprocessor'],
    weakContent: ['struct', 'union', 'enum', 'bitwise', 'recursion', 'switch case', 'do while', 'array', 'string.h'],
    rawPatterns: [
      { label: '#include', regex: /^\s*#include\s*[<"][^>"\n]+[>"]/m },
      { label: '#define', regex: /^\s*#define\s+[A-Za-z_]\w*/m },
      { label: 'int-main', regex: /\b(?:int|void)\s+main\s*\(/ },
      { label: 'printf-scanf', regex: /\b(?:printf|scanf|fprintf|malloc|calloc|free)\s*\(/ }
    ]
  },
  COA: {
    extensions: [],
    filenameRegexes: [/\bcoa\b/i, /\bcomputer[\s_-]*(?:organization|architecture)\b/i, /\bmicroarchitecture\b/i],
    strongContent: [
      'coa', 'computer organization', 'computer architecture', 'alu', 'arithmetic logic unit',
      'control unit', 'instruction cycle', 'fetch decode execute', 'pipeline', 'pipelining',
      'cache memory', 'cache hit', 'cache miss', 'addressing mode', 'addressing modes',
      'risc', 'cisc', 'von neumann', 'harvard architecture', 'microarchitecture',
      'datapath', 'flip flop', 'multiplexer', 'virtual memory', 'memory hierarchy',
      'dma', 'interrupt handling', 'program counter', 'instruction register', 'opcode',
      'assembly language', 'bus architecture', 'boolean algebra', 'logic gate', 'logic gates',
      'ieee 754', 'twos complement', 'booth algorithm', 'hardwired control', 'microprogrammed'
    ],
    weakContent: ['cpu', 'registers', 'accumulator', 'ram', 'rom', 'paging', 'throughput', 'clock cycle', 'binary', 'hexadecimal'],
    rawPatterns: [
      { label: 'fetch-decode-execute', regex: /\bfetch[\s/-]+decode[\s/-]+execute\b/i },
      { label: 'registers-alu', regex: /\b(?:MAR|MDR|PC|IR|AC|ALU)\b/ }
    ]
  },
  Excel: {
    extensions: ['.xlsx', '.xlsm'],
    filenameRegexes: [/\bexcel\b/i, /\bspreadsheet\b/i, /\bworkbook\b/i, /\bpivot\b/i],
    strongContent: [
      'excel', 'microsoft excel', 'spreadsheet', 'workbook', 'worksheet',
      'vlookup', 'xlookup', 'hlookup', 'pivot table', 'pivottable',
      'sumif', 'countif', 'conditional formatting', 'vba', 'macro', 'macros',
      'xlsm', 'xlsx', 'cell reference', 'freeze panes', 'data validation', 'power query'
    ],
    weakContent: ['formula', 'formulas', 'rowcount', 'headers', 'sheet', 'rows', 'columns', 'chart', 'cells', 'average', 'sum'],
    rawPatterns: [
      { label: 'excel-formula', regex: /=(?:SUM|AVERAGE|COUNT|COUNTA|IF|SUMIF|COUNTIF|VLOOKUP|XLOOKUP|HLOOKUP|INDEX|MATCH|MIN|MAX)\s*\(/i },
      { label: 'sheet-structure', regex: /^Sheet:\s+.+\nHeaders:/m }
    ]
  },
  Mathematics: {
    extensions: [],
    filenameRegexes: [/\bmath(?:ematics|s|ematical)?\b/i, /\bcalculus\b/i, /\balgebra\b/i, /\bstats\b/i, /\bstatistics\b/i],
    strongContent: [
      'mathematics', 'mathematical', 'maths', 'calculus', 'linear algebra',
      'derivative', 'differentiation', 'integral', 'integration', 'eigenvalue', 'eigenvector',
      'differential equation', 'determinant', 'trigonometry', 'probability distribution',
      'bayes theorem', 'standard deviation', 'variance', 'binomial theorem', 'polynomial',
      'logarithm', 'fourier', 'laplace'
    ],
    weakContent: ['math', 'algebra', 'matrix', 'matrices', 'probability', 'statistics', 'theorem', 'proof', 'equation', 'equations', 'vector', 'vectors', 'limit', 'limits'],
    rawPatterns: []
  },
  Physics: {
    extensions: [],
    filenameRegexes: [/\bphys(?:ics)?\b/i, /\bphy\b/i, /\bmechanics\b/i, /\bthermodynamics\b/i],
    strongContent: [
      'physics', 'mechanics', 'kinematics', 'thermodynamics', 'entropy',
      'optics', 'refraction', 'diffraction', 'quantum mechanics', 'electromagnetism',
      'newton law', 'newtons law', 'ohms law', 'gravitational', 'wavelength',
      'momentum', 'acceleration', 'magnetic field', 'electric field', 'capacitance', 'inductance'
    ],
    weakContent: ['phys', 'phy', 'velocity', 'force', 'energy', 'motion', 'electricity', 'voltage', 'resistance', 'circuit', 'wave', 'mass'],
    rawPatterns: []
  },
  Chemistry: {
    extensions: [],
    filenameRegexes: [/\bchem(?:istry|ical)?\b/i, /\borganic[\s_-]*chem\b/i, /\bstoichiometry\b/i],
    strongContent: [
      'chemistry', 'chemical reaction', 'chemical reactions', 'reactions', 'molecule', 'molecules', 'molecular',
      'stoichiometry', 'titration', 'covalent bond', 'ionic bond', 'periodic table',
      'hydrocarbon', 'catalyst', 'molarity', 'molality', 'oxidation', 'reduction',
      'enthalpy', 'gibbs free energy', 'organic chemistry', 'inorganic chemistry', 'valence electron'
    ],
    weakContent: ['chem', 'chemical', 'reaction', 'atom', 'atoms', 'atomic', 'valence', 'covalent', 'ionic', 'acid', 'base', 'ph', 'solution', 'compound'],
    rawPatterns: []
  },
  Biology: {
    extensions: [],
    filenameRegexes: [/\bbio(?:logy)?\b/i, /\bgenetics\b/i, /\banatomy\b/i, /\bbotany\b/i, /\bzoology\b/i],
    strongContent: [
      'biology', 'life science', 'cell division', 'mitosis', 'meiosis',
      'photosynthesis', 'cellular respiration', 'genetics', 'chromosome', 'chromosomes',
      'protein synthesis', 'transcription', 'translation', 'enzyme', 'enzymes',
      'ecosystem', 'taxonomy', 'anatomy', 'botany', 'zoology', 'mitochondria'
    ],
    weakContent: ['bio', 'organism', 'organisms', 'dna', 'rna', 'cell', 'cells', 'tissue', 'species', 'evolution'],
    rawPatterns: []
  },
  'General Notes': {
    extensions: [],
    filenameRegexes: [/\b(?:notes|report|summary|syllabus|timetable|agenda|homework|study[\s_-]*guide|overview)\b/i],
    strongContent: ['study guide', 'lecture notes', 'meeting notes', 'course syllabus', 'semester schedule', 'submission checklist', 'submission guidelines', 'action items', 'table of contents'],
    weakContent: ['notes', 'summary', 'lecture', 'report', 'assignment', 'homework', 'syllabus', 'timetable', 'agenda', 'schedule', 'deadline', 'chapter', 'overview', 'introduction', 'conclusion', 'topic', 'student', 'semester'],
    rawPatterns: []
  }
};

function normalize(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function matchesTerm(text, term) {
  const normalizedText = ` ${normalize(text)} `;
  const normalizedTerm = normalize(term);
  if (!normalizedTerm) return false;
  return normalizedText.includes(` ${normalizedTerm} `);
}

function semanticGroupsFor(text) {
  const matches = [];
  for (const [group, terms] of Object.entries(semanticGroups)) {
    const matchedTerms = terms.filter((term) => matchesTerm(text, term));
    if (matchedTerms.length) matches.push({ group, matchedTerms });
  }
  return matches;
}

function inferDocumentType(extension, options = {}, file = {}) {
  if (options.empty || file.empty || file.size === 0) return 'empty';
  if (options.corrupted || file.corrupted) return 'corrupted';
  if (extension === '.pdf') return 'pdf';
  if (extension === '.docx') return 'docx';
  if (extension === '.pptx') return 'pptx';
  if (extension === '.xlsx' || extension === '.xlsm') return 'spreadsheet';
  if (extension === '.py') return 'python';
  if (extension === '.c' || extension === '.h') return 'c';
  if (['.txt', '.md', '.csv', '.json', '.log'].includes(extension)) return 'text';
  if (UNSUPPORTED_KNOWN.has(extension)) return 'unsupported';
  return 'other';
}

function scoreSubject(subject, rule, { extension, basename, folderNames, content }) {
  const matchedFilename = [];
  const matchedFolder = [];
  const matchedContent = [];
  let extScore = 0;
  let nameScore = 0;
  let contentScore = 0;

  if (rule.extensions.includes(extension)) {
    extScore = extension === '.xlsx' || extension === '.xlsm' ? 0.26 : 0.28;
  }

  const normalizedBasename = normalize(basename);
  for (const regex of rule.filenameRegexes) {
    if (regex.test(normalizedBasename) || regex.test(basename)) matchedFilename.push(basename);
    for (const folder of folderNames) {
      const normalizedFolder = normalize(folder);
      if (!GENERIC_FOLDER_NAMES.has(folder.toLowerCase()) && (regex.test(normalizedFolder) || regex.test(folder))) {
        matchedFolder.push(folder);
      }
    }
  }
  if (matchedFilename.length) nameScore = Math.min(0.26, 0.22 + (matchedFilename.length - 1) * 0.04);
  else if (matchedFolder.length) nameScore = 0.14;

  if (content) {
    const strongHits = [];
    for (const term of rule.strongContent) {
      if (matchesTerm(content, term)) strongHits.push(term);
    }
    for (const pattern of rule.rawPatterns || []) {
      if (pattern.regex.test(content)) strongHits.push(pattern.label);
    }
    const uniqueStrong = [...new Set(strongHits)];
    const uniqueWeak = [...new Set((rule.weakContent || []).filter((term) => matchesTerm(content, term)))];
    matchedContent.push(...uniqueStrong, ...uniqueWeak.filter((term) => !uniqueStrong.includes(term)));

    // Excel structural bonus only applies if spreadsheet structure is extracted; General Notes weak words stay capped unless dense.
    const rawContentScore = uniqueStrong.length * 0.22 + uniqueWeak.length * (subject === 'General Notes' ? 0.1 : 0.08);
    const maxCap = subject === 'General Notes' ? 0.56 : 0.64;
    contentScore = Math.min(maxCap, rawContentScore);
    if (subject !== 'General Notes' && uniqueStrong.length >= 2) {
      contentScore = Math.min(0.76, contentScore + 0.14);
    }
  }

  const totalScore = Math.min(0.99, extScore + nameScore + contentScore);
  return {
    subject,
    extScore,
    nameScore,
    contentScore,
    totalScore,
    matchedFilename: [...new Set(matchedFilename)],
    matchedFolder: [...new Set(matchedFolder)],
    matchedContent
  };
}

function classifyFile(file, options = {}) {
  const extension = String(file.extension || path.extname(file.path || file.name || '')).toLowerCase();
  const format = SUPPORTED_FORMATS.has(extension) ? 'supported' : UNSUPPORTED_KNOWN.has(extension) ? 'unsupported' : 'unknown';
  const documentType = inferDocumentType(extension, options, file);
  const ancestorNames = (options.ancestorNames || String(file.path || '').split(/[\\/]/).slice(-4, -1)).filter(Boolean);
  const semanticText = [file.name, file.path, ...ancestorNames, options.content || ''].join(' ');
  const semanticMatches = semanticGroupsFor([file.name, file.path, ...ancestorNames].join(' '));
  const contentMatches = options.content ? semanticGroupsFor(options.content) : [];
  const semanticLabels = [...new Set([...semanticMatches, ...contentMatches].map((item) => item.group))];
  if ((extension === '.xlsx' || extension === '.xlsm') && !semanticLabels.includes('Spreadsheet')) semanticLabels.push('Spreadsheet');
  if ((extension === '.xlsx' || extension === '.xlsm') && !semanticLabels.includes('Excel')) semanticLabels.push('Excel');
  if (extension === '.py' && !semanticLabels.includes('Python')) semanticLabels.push('Python');
  if ((extension === '.c' || extension === '.h') && !semanticLabels.includes('C Programming')) semanticLabels.push('C Programming');

  const isEmpty = Boolean(options.empty || file.empty || file.size === 0);
  const isCorrupted = Boolean(options.corrupted || file.corrupted);
  const isDisappeared = Boolean(options.disappeared || file.disappeared);

  if (isDisappeared) {
    const warnings = ['File disappeared during scanning before analysis completed.'];
    const evidence = ['filesystem:file disappeared during scan'];
    return {
      ...file,
      format,
      documentType,
      semanticLabels,
      detectedSubject: 'Unknown / Needs Review',
      confidence: 0,
      evidence,
      classificationEvidence: evidence,
      warnings,
      needsReview: true,
      disappeared: true,
      analysisStatus: 'disappeared'
    };
  }

  if (isEmpty) {
    const warnings = ['Empty (0-byte) file detected before invoking document parser.'];
    const evidence = ['size:0 bytes', `extension:${extension || 'none'}`];
    return {
      ...file,
      format,
      documentType: 'empty',
      semanticLabels,
      detectedSubject: 'Unknown / Needs Review',
      confidence: 0,
      evidence,
      classificationEvidence: evidence,
      warnings,
      needsReview: true,
      empty: true,
      corrupted: false,
      analysisStatus: 'empty'
    };
  }

  if (isCorrupted) {
    const diagnostic = String(options.diagnostic || 'Parser could not decode file structure.').slice(0, 160);
    const warnings = [`Document appears corrupted or unreadable: ${diagnostic}`];
    const evidence = [`extension:${extension || 'none'}`, `parserError:${diagnostic}`];
    return {
      ...file,
      format,
      documentType: 'corrupted',
      semanticLabels,
      detectedSubject: 'Unknown / Needs Review',
      confidence: 0,
      evidence,
      classificationEvidence: evidence,
      warnings,
      needsReview: true,
      empty: false,
      corrupted: true,
      analysisStatus: 'corrupted'
    };
  }

  if (format !== 'supported') {
    const warnings = ['Unsupported file extension; document content was not extracted.'];
    const evidence = [`extension:${extension || 'none'} (unsupported)`];
    return {
      ...file,
      format,
      documentType,
      semanticLabels,
      detectedSubject: 'Unknown / Needs Review',
      confidence: 0.15,
      evidence,
      classificationEvidence: evidence,
      warnings,
      needsReview: true,
      analysisStatus: 'unsupported'
    };
  }

  const basename = path.basename(String(file.name || file.path || ''), extension);
  const content = typeof options.content === 'string' ? options.content : '';
  const hasContentAnalyzed = options.contentAnalyzed === true || typeof options.content === 'string';
  const trimmedContent = content.trim();

  const subjectScores = Object.entries(SUBJECT_RULES)
    .map(([subject, rule]) => scoreSubject(subject, rule, { extension, basename, folderNames: ancestorNames, content }))
    .sort((a, b) => b.totalScore - a.totalScore);

  const specificScores = subjectScores.filter((item) => item.subject !== 'General Notes');
  const topSpecific = specificScores[0];
  const secondSpecific = specificScores[1];
  const generalNotesScore = subjectScores.find((item) => item.subject === 'General Notes');

  let chosen = topSpecific && topSpecific.totalScore >= 0.2 ? topSpecific : (generalNotesScore && generalNotesScore.totalScore >= 0.2 ? generalNotesScore : topSpecific);
  let detectedSubject = chosen ? chosen.subject : 'Unknown / Needs Review';
  let rawConfidence = chosen ? chosen.totalScore : 0.2;
  const warnings = [];
  let needsReview = false;

  // Check if General Notes should win when extension/filename prior has zero confirming content
  if (
    generalNotesScore &&
    topSpecific &&
    (topSpecific.totalScore < 0.28 || (topSpecific.contentScore === 0 && generalNotesScore.contentScore >= 0.2)) &&
    generalNotesScore.totalScore >= topSpecific.totalScore
  ) {
    chosen = generalNotesScore;
    detectedSubject = 'General Notes';
    rawConfidence = generalNotesScore.totalScore;
  }

  if (hasContentAnalyzed && trimmedContent.length < 15) {
    warnings.push('Extracted document text is empty or too short for reliable classification.');
    needsReview = true;
    rawConfidence = Math.min(rawConfidence, 0.35);
    if (rawConfidence < 0.25) detectedSubject = 'Unknown / Needs Review';
  }

  // Detect filename/extension cue vs extracted content contradiction across specific subjects
  const topNameOnly = [...specificScores].sort((a, b) => (b.nameScore + b.extScore) - (a.nameScore + a.extScore))[0];
  const topContentOnly = [...specificScores].sort((a, b) => b.contentScore - a.contentScore)[0];
  if (
    hasContentAnalyzed &&
    topNameOnly &&
    topContentOnly &&
    (topNameOnly.nameScore >= 0.18 || topNameOnly.extScore >= 0.25) &&
    topContentOnly.contentScore >= 0.3 &&
    topNameOnly.subject !== topContentOnly.subject &&
    topContentOnly.contentScore > topNameOnly.contentScore + 0.12
  ) {
    detectedSubject = topContentOnly.subject;
    chosen = topContentOnly;
    rawConfidence = Math.min(Math.max(topContentOnly.contentScore, 0.45), 0.56);
    needsReview = true;
    warnings.push(`Filename/extension cue (${topNameOnly.subject}) conflicts with extracted content (${topContentOnly.subject}); review recommended.`);
  }

  // Prevent filename-only or extension-only classification when content was read with zero confirming terms
  if (
    hasContentAnalyzed &&
    trimmedContent.length >= 15 &&
    chosen &&
    chosen.contentScore === 0 &&
    detectedSubject !== 'Unknown / Needs Review'
  ) {
    const extOnly = chosen.extScore > 0 && chosen.nameScore === 0;
    rawConfidence = Math.min(rawConfidence, extOnly ? 0.34 : 0.48);
    needsReview = true;
    warnings.push('Filename or extension cue had no confirming domain terms in extracted content.');
    if (extOnly) detectedSubject = 'Unknown / Needs Review';
  }

  // Ambiguous competing specific subjects
  if (
    topSpecific &&
    secondSpecific &&
    secondSpecific.totalScore >= 0.24 &&
    Math.abs(topSpecific.totalScore - secondSpecific.totalScore) < 0.14 &&
    detectedSubject !== 'Unknown / Needs Review'
  ) {
    rawConfidence = Math.min(rawConfidence, 0.54);
    needsReview = true;
    warnings.push(`Ambiguous subject signals between ${topSpecific.subject} and ${secondSpecific.subject}; review recommended.`);
  }

  // Unrecognized or weak evidence fallback
  if (!chosen || rawConfidence < 0.3) {
    if (hasContentAnalyzed && trimmedContent.length >= 25 && (!chosen || chosen.totalScore < 0.2)) {
      detectedSubject = 'Unknown / Needs Review';
      rawConfidence = Math.min(rawConfidence, 0.28);
      needsReview = true;
      warnings.push('Insufficient subject-specific evidence; manual review required.');
    } else if (!hasContentAnalyzed && rawConfidence < 0.3) {
      detectedSubject = 'Unknown / Needs Review';
      rawConfidence = Math.min(rawConfidence, 0.3);
      needsReview = true;
      warnings.push('Weak path/filename evidence before content analysis.');
    }
  }

  if (detectedSubject === 'General Notes' && rawConfidence < 0.58) {
    needsReview = true;
    warnings.push('Classified as General Notes without strong subject specialization; confirm destination.');
  }

  if (detectedSubject === 'Unknown / Needs Review') {
    needsReview = true;
  }

  if (detectedSubject !== 'Unknown / Needs Review' && !semanticLabels.includes(detectedSubject)) {
    semanticLabels.push(detectedSubject);
  }

  const evidence = [];
  if (chosen?.extScore > 0) evidence.push(`extension:${extension}`);
  if (chosen?.matchedFilename?.length) evidence.push(`filename:${chosen.matchedFilename.slice(0, 2).join(',')}`);
  if (chosen?.matchedFolder?.length) evidence.push(`folder:${chosen.matchedFolder.slice(0, 2).join(',')}`);
  if (chosen?.matchedContent?.length) evidence.push(`content:${chosen.matchedContent.slice(0, 6).join(',')}`);
  if (!evidence.length) evidence.push(`extension:${extension || 'none'}`);

  const confidence = Number(Math.max(0, Math.min(1, rawConfidence)).toFixed(2));
  if (confidence < 0.55) needsReview = true;

  return {
    ...file,
    format,
    documentType,
    semanticLabels,
    detectedSubject,
    confidence,
    evidence,
    classificationEvidence: evidence,
    warnings: [...new Set(warnings)],
    needsReview,
    empty: false,
    corrupted: false,
    analysisStatus: hasContentAnalyzed ? 'analyzed' : 'metadata_only'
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
  const left = new Set(candidateText.split(' '));
  const right = new Set(expectedText.split(' '));
  const overlap = [...left].filter((token) => right.has(token)).length;
  const dice = (2 * overlap) / Math.max(left.size + right.size, 1);
  if (dice > 0) return Math.min(0.82, 0.5 + dice * 0.32);
  if (candidateText.length >= 3 && expectedText.length >= 3 && (candidateText.includes(expectedText) || expectedText.includes(candidateText))) return 0.7;
  return 0;
}

module.exports = {
  SUPPORTED_FORMATS,
  UNSUPPORTED_KNOWN,
  COLLEGE_SUBJECTS,
  semanticGroups,
  normalize,
  semanticGroupsFor,
  semanticSimilarity,
  classifyFile
};
