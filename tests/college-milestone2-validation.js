const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const JSZip = require('jszip');
const ExcelJS = require('exceljs');
const { SANDBOX_ROOT } = require('../src/sandboxGuard');
const { buildContextSnapshot, detectExactDuplicates } = require('../src/context/contextManager');
const { COLLEGE_SUBJECTS } = require('../src/context/fileClassifier');
const { DEFAULT_LIMITS, streamSha256, fingerprintFile } = require('../src/context/workspaceScanner');
const { createAgentTools, MAX_DOCUMENT_BYTES } = require('../src/agentTools');

const base = path.join(SANDBOX_ROOT, 'college_milestone2_validation');
const rel = (name) => `./sandbox_demo/college_milestone2_validation/${name}`;

function makeTask(readDir, writeDir = rel('output')) {
  return {
    id: 'college-m2-validation',
    instruction: 'Validate streaming hashing and labelled classification corpus.',
    snapshotEntries: [],
    grants: {
      READ: [readDir],
      WRITE: [writeDir],
      ALLOWED_DELETE_PREFIXES: [],
      actionPermissions: {
        read: true,
        write: true,
        create: true,
        copy: false,
        move: false,
        rename: false,
        delete: false,
        generate_document: true,
        execute_workflow: true
      }
    },
    taskContext: {
      outputTarget: writeDir,
      workflowDefinition: { expectedFolders: [] }
    }
  };
}

async function createPptx(slides) {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>');
  zip.file('ppt/presentation.xml', '<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>');
  slides.forEach((txt, idx) => {
    const safe = String(txt).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    zip.file(
      `ppt/slides/slide${idx + 1}.xml`,
      `<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${safe}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`
    );
  });
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function createWorkbook(sheetName, col1, col2) {
  const wb = new ExcelJS.Workbook();
  const sheet = wb.addWorksheet(sheetName);
  sheet.columns = [{ header: 'Topic', key: 'topic' }, { header: 'Formula', key: 'formula' }];
  sheet.addRow({ topic: col1, formula: col2 });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

function writeRepeatedChunkFile(filePath, chunk, count) {
  const fd = fs.openSync(filePath, 'w');
  try {
    for (let i = 0; i < count; i += 1) {
      fs.writeSync(fd, chunk);
    }
  } finally {
    fs.closeSync(fd);
  }
}

async function testPartAStreamingSha256() {
  const dupDir = path.join(base, 'part_a_large');
  fs.mkdirSync(dupDir, { recursive: true });

  // Build 5.5 MB files (> DEFAULT_LIMITS.maxFingerprintBytes 2MB AND > MAX_DOCUMENT_BYTES 5MB)
  const chunkSize = 64 * 1024;
  const blockCount = 88; // 88 * 64 KB = 5.5 MB
  const chunkA = Buffer.alloc(chunkSize, 0x41); // 'A'
  chunkA.write('PYTHON PANDAS NUMPY VECTOR ', 0, 'utf8');
  const fileLarge1 = path.join(dupDir, 'large_archive_alpha.txt');
  const fileLarge2 = path.join(dupDir, 'large_archive_beta.txt');
  writeRepeatedChunkFile(fileLarge1, chunkA, blockCount);
  writeRepeatedChunkFile(fileLarge2, chunkA, blockCount);

  // Near-identical 5.5 MB file differing only in final chunk tail (proves COMPLETE file is hashed)
  const fileLargeNearDup = path.join(dupDir, 'large_archive_tail_diff.txt');
  writeRepeatedChunkFile(fileLargeNearDup, chunkA, blockCount - 1);
  const chunkTail = Buffer.from(chunkA);
  chunkTail[chunkSize - 1] = 0x5a; // modify last byte of the 5.5 MB file
  fs.appendFileSync(fileLargeNearDup, chunkTail);

  const expectedLargeSize = chunkSize * blockCount;
  assert.ok(expectedLargeSize > DEFAULT_LIMITS.maxFingerprintBytes, 'Test file must exceed 2 MB maxFingerprintBytes');
  assert.ok(expectedLargeSize > MAX_DOCUMENT_BYTES, 'Test file must exceed 5 MB MAX_DOCUMENT_BYTES');

  const task = makeTask(rel('part_a_large'));
  const snapshot = await buildContextSnapshot(task, { expectedFolders: [] });
  const tools = createAgentTools(task);

  // Confirm 5 MB read_document extraction limit stays intact independently
  await assert.rejects(
    tools.read_document({ path: rel('part_a_large/large_archive_alpha.txt') }),
    /exceeds \d+ byte processing limit/i
  );

  // Confirm all three 5.5 MB files received real streaming SHA-256 digests and exact duplicate grouping worked
  const aMeta = snapshot.files.find((f) => f.name === 'large_archive_alpha.txt');
  const bMeta = snapshot.files.find((f) => f.name === 'large_archive_beta.txt');
  const cMeta = snapshot.files.find((f) => f.name === 'large_archive_tail_diff.txt');
  assert.ok(aMeta.sha256 && aMeta.sha256.length === 64, '5.5 MB file must get full SHA-256');
  assert.strictEqual(aMeta.sha256, bMeta.sha256);
  assert.notStrictEqual(aMeta.sha256, cMeta.sha256, 'Tail byte diff in 5.5 MB file must change hash');
  assert.strictEqual(snapshot.exactDuplicates.length, 1);
  assert.strictEqual(snapshot.exactDuplicates[0].fileSize, expectedLargeSize);
  assert.strictEqual(snapshot.exactDuplicates[0].sha256, aMeta.sha256);

  // fingerprintFile also streams > 2 MB files accurately
  const streamedFp = await fingerprintFile(fileLarge1);
  assert.strictEqual(streamedFp.sha256, aMeta.sha256);
  assert.strictEqual(streamedFp.size, expectedLargeSize);

  // Metadata fingerprints must NEVER be grouped as exact duplicates even if meta strings match
  const fakeMetaDuplicates = detectExactDuplicates([
    { path: './a.bin', name: 'a.bin', size: 3000000, sha256: null, fingerprint: 'meta:3000000:1700000000' },
    { path: './b.bin', name: 'b.bin', size: 3000000, sha256: null, fingerprint: 'meta:3000000:1700000000' }
  ]);
  assert.strictEqual(fakeMetaDuplicates.length, 0, 'Metadata fingerprints must never be treated as exact hashes');

  // File changing mid-stream must be detected and rejected as FILE_CHANGED_DURING_HASH
  const mutatingFile = path.join(dupDir, 'mutating_mid_hash.txt');
  writeRepeatedChunkFile(mutatingFile, chunkA, 4); // 256 KB (4 chunks)
  let mutated = false;
  await assert.rejects(
    streamSha256(mutatingFile, {
      onChunk: async () => {
        if (!mutated) {
          mutated = true;
          fs.appendFileSync(mutatingFile, 'APPENDED_MID_STREAM');
        }
      }
    }),
    (err) => err && err.code === 'FILE_CHANGED_DURING_HASH'
  );

  // File disappearing mid-stream must throw ENOENT without hanging
  const vanishDuringHash = path.join(dupDir, 'vanish_mid_hash.txt');
  writeRepeatedChunkFile(vanishDuringHash, chunkA, 3);
  await assert.rejects(
    streamSha256(vanishDuringHash, {
      onChunk: async () => {
        if (fs.existsSync(vanishDuringHash)) fs.unlinkSync(vanishDuringHash);
      }
    }),
    (err) => err && err.code === 'ENOENT'
  );

  return { largeSizeBytes: expectedLargeSize, sha256: aMeta.sha256 };
}

async function testPartBLabelledCorpus() {
  const corpusDir = path.join(base, 'part_b_corpus');
  fs.mkdirSync(corpusDir, { recursive: true });

  const prepTask = makeTask(rel('part_b_corpus'), rel('part_b_corpus'));
  const prepTools = createAgentTools(prepTask);

  // Helper to register labelled test cases
  const corpusSpec = [];
  const addText = (filename, content, expectedSubject, opts = {}) => {
    fs.writeFileSync(path.join(corpusDir, filename), content);
    corpusSpec.push({ filename, expectedSubject, ...opts });
  };
  const addPdf = async (filename, content, expectedSubject, opts = {}) => {
    await prepTools.generate_report({ path: rel(`part_b_corpus/${filename}`), content });
    corpusSpec.push({ filename, expectedSubject, ...opts });
  };
  const addDocx = async (filename, content, expectedSubject, opts = {}) => {
    await prepTools.generate_report({ path: rel(`part_b_corpus/${filename}`), content });
    corpusSpec.push({ filename, expectedSubject, ...opts });
  };

  // Standard labelled samples across all 10 subjects
  addText('matrix_transform.py', 'import numpy as np\n\ndef compute_inverse(mat):\n    return np.linalg.inv(mat)\n', 'Python');
  await addDocx('pandas_lab.docx', 'Python DataFrame cleaning with pandas, numpy arrays, list comprehension, and pytest unit tests.', 'Python');

  addText('memory_pool.c', '#include <stdio.h>\n#include <stdlib.h>\nint main() { void *p = malloc(sizeof(int) * 4); printf("%p", p); free(p); return 0; }', 'C Programming');
  addText('buffer_ops.h', '#ifndef BUFFER_OPS_H\n#define BUFFER_OPS_H\n#include <stdio.h>\ntypedef struct { int size; } Buffer;\n#endif\n', 'C Programming');

  fs.writeFileSync(path.join(corpusDir, 'cpu_datapath.pptx'), await createPptx(['COA Instruction Cycle and ALU Datapath', 'Pipelining, Cache Memory Hit Ratio, RISC Architecture']));
  corpusSpec.push({ filename: 'cpu_datapath.pptx', expectedSubject: 'COA' });
  await addPdf('memory_hierarchy.pdf', 'Computer Organization and Architecture: virtual memory, cache miss penalty, addressing modes, and Von Neumann registers.', 'COA');

  fs.writeFileSync(path.join(corpusDir, 'sales_dashboard.xlsx'), await createWorkbook('PivotSummary', 'Microsoft Excel VLOOKUP and Pivot Table', '=SUMIF(A2:A10, "East", B2:B10)'));
  corpusSpec.push({ filename: 'sales_dashboard.xlsx', expectedSubject: 'Excel' });
  fs.writeFileSync(path.join(corpusDir, 'macro_ledger.xlsm'), await createWorkbook('MacroLedger', 'Excel VBA Macro XLOOKUP Conditional Formatting', '=AVERAGE(B2:B20)'));
  corpusSpec.push({ filename: 'macro_ledger.xlsm', expectedSubject: 'Excel' });

  await addPdf('linear_algebra.pdf', 'Mathematics Linear Algebra: eigenvalues, eigenvectors, determinant, integral calculus, and polynomial proof.', 'Mathematics');
  addText('diff_eq_sheet.txt', 'Differential equation solutions using integration, Laplace transform, theorem proof, and derivatives.', 'Mathematics');

  await addDocx('optics_lab.docx', 'Physics Optics and Mechanics: wave refraction, diffraction, Newton law of motion, velocity, momentum, and thermodynamics.', 'Physics');
  addText('circuit_physics.txt', 'Physics electromagnetism, capacitance, inductance, magnetic field, and Ohms law voltage measurements.', 'Physics');

  addText('organic_synthesis.txt', 'Organic chemistry molecular structure, covalent bond, stoichiometry, titration molarity, and catalyst reaction enthalpy.', 'Chemistry');
  await addDocx('acid_base_lab.docx', 'Chemistry lab reaction: periodic table elements, ionic bond, acid base titration, and chemical stoichiometry.', 'Chemistry');

  addText('cell_genetics.txt', 'Biology genetics: mitosis, meiosis, DNA transcription, RNA translation, enzymes, and cellular respiration.', 'Biology');
  await addDocx('botany_notes.docx', 'Biology anatomy and botany: photosynthesis in chloroplasts, ecosystem taxonomy, and organism evolution.', 'Biology');

  addText('weekly_agenda.txt', 'Lecture notes and study guide checklist: semester schedule, assignment deadline reminder, and meeting action items.', 'General Notes');
  await addDocx('course_overview.docx', 'Course syllabus summary and study guide introduction, chapter overview, and semester timetable.', 'General Notes');

  addText('opaque_dump.txt', 'Zxqv 8819 alpha beta random identifier sequence without domain concepts.', 'Unknown / Needs Review', { expectReview: true });
  addText('blank_sample.txt', '', 'Unknown / Needs Review', { expectReview: true });

  // Misleading filenames and contradictory content (explicit requirements!)
  await addPdf(
    'python_assignment.pdf',
    'Chemistry Titration Experiment: stoichiometry, molarity calculation, covalent bond vs ionic bond, and catalyst reaction enthalpy.',
    'Chemistry',
    { expectOverride: true, expectContradiction: true, maxConfidence: 0.56 }
  );
  addText(
    'random_notes.txt',
    'Computer Organization and Architecture: fetch-decode-execute instruction cycle, ALU datapath, pipelining hazards, and cache memory.',
    'COA',
    { expectOverride: true }
  );
  await addDocx(
    'final_report.docx',
    'Mathematics Calculus: definite integral, partial derivative, eigenvalues of matrices, linear algebra theorem, and Laplace transform.',
    'Mathematics',
    { expectOverride: true }
  );
  addText(
    'copy.py',
    'Today the campus cafeteria opens early for registration and student orientation welcome sessions.',
    'Unknown / Needs Review',
    { expectReview: true, maxConfidence: 0.34 }
  );

  // Additional weak-evidence & ambiguous controls
  addText(
    'mixed_science.txt',
    'Physics thermodynamics entropy quantum mechanics alongside Chemistry stoichiometry titration catalyst chemical reactions.',
    null, // Ambiguous: top two compete closely, must require review regardless of tie-break winner
    { expectAmbiguous: true, maxConfidence: 0.54 }
  );
  addText(
    'biology_placeholder.txt',
    'General draft sentence mentioning nothing specific about any scientific domain or laboratory topic.',
    null, // Filename-only cue with zero content reinforcement must stay low confidence & review
    { expectReview: true, maxConfidence: 0.48 }
  );

  const task = makeTask(rel('part_b_corpus'));
  const snapshot = await buildContextSnapshot(task, { expectedFolders: [] });

  // Verify ambiguity & weak evidence constraints explicitly
  const byName = (name) => snapshot.files.find((f) => f.name === name);
  for (const spec of corpusSpec) {
    const res = byName(spec.filename);
    assert.ok(res, `Missing file in snapshot: ${spec.filename}`);
    if (spec.expectOverride) {
      assert.strictEqual(res.detectedSubject, spec.expectedSubject, `Content should override misleading filename on ${spec.filename}, got ${res.detectedSubject}`);
    }
    if (spec.expectContradiction) {
      assert.strictEqual(res.needsReview, true, `Contradictory file ${spec.filename} must require review`);
      assert.ok(res.warnings.some((w) => /conflict/i.test(w)), `Contradictory file ${spec.filename} must include conflict warning`);
    }
    if (spec.expectAmbiguous) {
      assert.strictEqual(res.needsReview, true, `Ambiguous file ${spec.filename} must require review`);
      assert.ok(res.warnings.some((w) => /ambiguous/i.test(w)), `Ambiguous file ${spec.filename} must warn about ambiguity`);
    }
    if (spec.expectReview) {
      assert.strictEqual(res.needsReview, true, `Weak/unknown file ${spec.filename} must require review`);
    }
    if (spec.maxConfidence !== undefined) {
      assert.ok(res.confidence <= spec.maxConfidence, `${spec.filename} confidence ${res.confidence} exceeded ceiling ${spec.maxConfidence}`);
    }
  }

  // Build confusion matrix for all items with a single ground-truth expectedSubject
  const scoredItems = corpusSpec.filter((item) => item.expectedSubject);
  const subjects = [...COLLEGE_SUBJECTS];
  const matrix = {};
  for (const actual of subjects) {
    matrix[actual] = {};
    for (const pred of subjects) matrix[actual][pred] = 0;
  }

  const perSubjectStats = {};
  for (const s of subjects) perSubjectStats[s] = { total: 0, correct: 0, avgConfidence: 0 };

  let totalCorrect = 0;
  const misclassified = [];
  for (const item of scoredItems) {
    const pred = byName(item.filename).detectedSubject;
    const conf = byName(item.filename).confidence;
    matrix[item.expectedSubject][pred] = (matrix[item.expectedSubject][pred] || 0) + 1;
    perSubjectStats[item.expectedSubject].total += 1;
    perSubjectStats[item.expectedSubject].avgConfidence += conf;
    if (pred === item.expectedSubject) {
      totalCorrect += 1;
      perSubjectStats[item.expectedSubject].correct += 1;
    } else {
      misclassified.push({ file: item.filename, expected: item.expectedSubject, predicted: pred, confidence: conf });
    }
  }

  for (const s of subjects) {
    if (perSubjectStats[s].total > 0) {
      perSubjectStats[s].accuracy = Number((perSubjectStats[s].correct / perSubjectStats[s].total).toFixed(3));
      perSubjectStats[s].avgConfidence = Number((perSubjectStats[s].avgConfidence / perSubjectStats[s].total).toFixed(2));
    }
  }

  const overallAccuracy = Number((totalCorrect / scoredItems.length).toFixed(3));
  assert.strictEqual(misclassified.length, 0, `Misclassified labelled samples: ${JSON.stringify(misclassified)}`);

  return {
    totalLabelledSamples: scoredItems.length,
    totalCorrect,
    overallAccuracy,
    perSubjectStats,
    matrix
  };
}

async function main() {
  fs.rmSync(base, { recursive: true, force: true });
  try {
    const partAResult = await testPartAStreamingSha256();
    const partBResult = await testPartBLabelledCorpus();
    console.log('PART_A_STREAMING_SHA256:', JSON.stringify(partAResult));
    console.log('PART_B_PER_SUBJECT:', JSON.stringify(partBResult.perSubjectStats));
    console.log('PART_B_CONFUSION_MATRIX:', JSON.stringify(partBResult.matrix));
    console.log(`Milestone 2.1 validation passed: streaming SHA-256 + ${partBResult.totalCorrect}/${partBResult.totalLabelledSamples} (${(partBResult.overallAccuracy * 100).toFixed(1)}%) labelled corpus accuracy.`);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
