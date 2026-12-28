const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const JSZip = require('jszip');
const ExcelJS = require('exceljs');
const { SANDBOX_ROOT } = require('../src/sandboxGuard');
const { buildContextSnapshot } = require('../src/context/contextManager');
const { analyzeDocuments } = require('../src/context/documentAnalyzer');
const { classifyFile } = require('../src/context/fileClassifier');
const { createAgentTools } = require('../src/agentTools');

const base = path.join(SANDBOX_ROOT, 'college_milestone2_verify');
const rel = (name) => `./sandbox_demo/college_milestone2_verify/${name}`;

function makeTask(readDir, writeDir = rel('output')) {
  return {
    id: 'college-m2-verify',
    instruction: 'Scan and classify college documents safely.',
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

async function createMinimalPptxBuffer(slides = [], notes = []) {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>');
  zip.file('ppt/presentation.xml', '<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>');
  slides.forEach((slideText, idx) => {
    const escaped = String(slideText).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    zip.file(
      `ppt/slides/slide${idx + 1}.xml`,
      `<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${escaped}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`
    );
  });
  notes.forEach((noteText, idx) => {
    const escaped = String(noteText).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    zip.file(
      `ppt/notesSlides/notesSlide${idx + 1}.xml`,
      `<?xml version="1.0" encoding="UTF-8"?><p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${escaped}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`
    );
  });
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function createMinimalWorkbookBuffer(sheetName = 'PivotGradebook', rowText = 'VLOOKUP & PIVOT TABLE workbook analysis') {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(sheetName);
  sheet.columns = [
    { header: 'Formula', key: 'formula' },
    { header: 'SpreadsheetMetric', key: 'metric' }
  ];
  sheet.addRow({ formula: rowText, metric: '=SUM(B2:B5)' });
  sheet.addRow({ formula: 'Excel macro worksheet conditional formatting', metric: '98' });
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

async function main() {
  fs.rmSync(base, { recursive: true, force: true });
  const inputDir = path.join(base, 'inputs');
  const folderA = path.join(inputDir, 'folder_a');
  const folderB = path.join(inputDir, 'folder_b');
  const outputDir = path.join(base, 'output');
  fs.mkdirSync(folderA, { recursive: true });
  fs.mkdirSync(folderB, { recursive: true });
  fs.mkdirSync(outputDir, { recursive: true });

  const helperTask = makeTask(rel('inputs'), rel('inputs'));
  const helperTools = createAgentTools(helperTask);

  try {
    // 1. Python (.py + generic-named Python script)
    fs.writeFileSync(
      path.join(folderA, 'data_cleaner.py'),
      'import pandas as pd\nimport numpy as np\n\ndef clean_scores(df):\n    return df.dropna()\n\nif __name__ == "__main__":\n    print("Python list comprehension ready")\n'
    );
    fs.writeFileSync(
      path.join(folderB, 'script_draft.py'),
      'from flask import Flask\nimport pytest\n\ndef create_app():\n    return Flask(__name__)\n'
    );

    // 2. C Programming (.c, .h, and .txt)
    fs.writeFileSync(
      path.join(folderA, 'linked_list.c'),
      '#include <stdio.h>\n#include <stdlib.h>\n\nstruct Node { int data; };\nint main(void) {\n    int *ptr = (int *)malloc(sizeof(int));\n    printf("C programming pointer %p\\n", (void *)ptr);\n    free(ptr);\n    return 0;\n}\n'
    );
    fs.writeFileSync(
      path.join(folderA, 'stack_utils.h'),
      '#ifndef STACK_UTILS_H\n#define STACK_UTILS_H\n#include <stdio.h>\ntypedef struct { int top; } Stack;\n#endif\n'
    );
    fs.writeFileSync(
      path.join(folderB, 'c_pointers_guide.txt'),
      'C Language Lecture Notes: scanf, printf, malloc, calloc, sizeof operator, and header file declarations.'
    );

    // 3. COA (generic filename classified via extracted content)
    fs.writeFileSync(
      path.join(folderA, 'report_final.txt'),
      'Computer Organization and Architecture unit: ALU, Control Unit, Instruction Cycle, fetch-decode-execute, pipelining hazards, cache memory hit ratio, and RISC vs CISC addressing modes.'
    );

    // 4. Excel (.xlsx and .xlsm)
    const wbXlsxBuffer = await createMinimalWorkbookBuffer('PivotGradebook', 'VLOOKUP & PIVOT TABLE workbook analysis');
    const wbXlsmBuffer = await createMinimalWorkbookBuffer('MacroBudget', 'Excel VBA macro budget worksheet conditional formatting');
    fs.writeFileSync(path.join(folderA, 'grade_tracker.xlsx'), wbXlsxBuffer);
    fs.writeFileSync(path.join(folderB, 'macro_budget.xlsm'), wbXlsmBuffer);

    // 5. PPTX extraction & classification
    const pptxBuffer = await createMinimalPptxBuffer(
      ['Computer Architecture & Microarchitecture Overview', 'Datapath, ALU, Von Neumann bottleneck & Cache Hierarchy'],
      ['Remember to mention Instruction Cycle stages']
    );
    fs.writeFileSync(path.join(folderA, 'slides_deck.pptx'), pptxBuffer);

    // 6. PDF, DOCX, TXT reading (Mathematics, Physics, Biology, Chemistry, General Notes)
    await helperTools.generate_report({
      path: rel('inputs/folder_a/calculus_unit.pdf'),
      content: 'Mathematics Calculus Unit\nDifferentiation, definite integral, eigenvalues, eigenvectors, and linear algebra matrices.'
    });
    await helperTools.generate_report({
      path: rel('inputs/folder_a/mechanics_review.docx'),
      content: 'Physics Mechanics and Thermodynamics\nNewton law of motion, momentum, entropy, optics refraction, and Ohms law circuit analysis.'
    });
    await helperTools.generate_report({
      path: rel('inputs/folder_b/bio_genetics.docx'),
      content: 'Biology Cell Division\nMitosis, meiosis, DNA transcription, protein synthesis enzymes, and photosynthesis.'
    });
    fs.writeFileSync(
      path.join(folderB, 'chem_lab.txt'),
      'Chemistry Titration Experiment: stoichiometry, covalent bond, molarity, catalyst, and chemical reactions.'
    );
    fs.writeFileSync(
      path.join(folderB, 'semester_notes.txt'),
      'Lecture Notes & Study Guide\nSemester schedule, assignment deadline reminder, and action items checklist for Friday review.'
    );

    // 7. Exact SHA-256 duplicate (different filenames, identical bytes)
    const dupContent = Buffer.from('Python pandas dataframe numpy tutorial assignment 1 solution.\ndef solve():\n    return [x * 2 for x in range(5)]\n', 'utf8');
    const expectedDupSha = crypto.createHash('sha256').update(dupContent).digest('hex');
    fs.writeFileSync(path.join(folderA, 'py_homework_v1.txt'), dupContent);
    fs.writeFileSync(path.join(folderB, 'python_copy_submitted.txt'), dupContent);

    // 8 & 9. Same filename different contents + similar filenames different contents + different size
    fs.writeFileSync(path.join(folderA, 'shared_notes.txt'), 'Physics mechanics and kinematics wave interference.');
    fs.writeFileSync(path.join(folderB, 'shared_notes.txt'), 'Chemistry stoichiometry chemical reaction catalyst titration with extra content.');
    fs.writeFileSync(path.join(folderA, 'python_lab1.txt'), 'Python dictionary and tuple exercise one.');
    fs.writeFileSync(path.join(folderA, 'python_lab2.txt'), 'Python dictionary and tuple exercise two!');

    // 10, 11, 12 + zero-byte PDF
    fs.writeFileSync(path.join(folderA, 'empty_plain.txt'), '');
    fs.writeFileSync(path.join(folderA, 'empty_doc.docx'), '');
    fs.writeFileSync(path.join(folderA, 'empty_slides.pptx'), '');
    fs.writeFileSync(path.join(folderA, 'empty_sheet.pdf'), '');

    // 13. Corrupted documents (PDF, DOCX, PPTX, XLSX, and invalid UTF-8 .py)
    fs.writeFileSync(path.join(folderB, 'broken.pdf'), Buffer.from('%PDF-1.7 CORRUPTED STREAM GARBAGE ###'));
    fs.writeFileSync(path.join(folderB, 'broken.docx'), Buffer.from('NOT_A_VALID_DOCX_ZIP_ARCHIVE'));
    fs.writeFileSync(path.join(folderB, 'broken.pptx'), Buffer.from('NOT_A_VALID_PPTX_ZIP_ARCHIVE'));
    fs.writeFileSync(path.join(folderB, 'broken.xlsx'), Buffer.from('NOT_A_VALID_XLSX_ZIP_ARCHIVE'));
    fs.writeFileSync(path.join(folderB, 'broken_encoding.py'), Buffer.from([0xff, 0xfe, 0x00, 0x01, 0x99]));

    // 14. Unsupported extensions
    fs.writeFileSync(path.join(folderB, 'diagram.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    fs.writeFileSync(path.join(folderB, 'archive.xyz'), Buffer.from('custom binary extension content'));

    // 15. Ambiguous + filename-conflict + weak filename-only + unrecognized
    fs.writeFileSync(
      path.join(folderA, 'mixed_topics.txt'),
      'Python pandas dataframe numpy matplotlib alongside COA ALU pipelining cache memory instruction cycle von neumann.'
    );
    fs.writeFileSync(
      path.join(folderB, 'python_quiz.txt'),
      '#include <stdio.h>\n#include <stdlib.h>\nint main() { printf("C programming pointer malloc sizeof"); return 0; }'
    );
    fs.writeFileSync(
      path.join(folderB, 'physics_placeholder.txt'),
      'Lorem ipsum dolor sit amet, consectetur adipiscing elit, placeholder draft text without any subject terms.'
    );
    fs.writeFileSync(
      path.join(folderA, 'misc_9981.txt'),
      'Zxqv plmk alpha beta 99812345 random token sample.'
    );

    // Track initial mtimes/files to prove zero mutations occur during scan/analysis
    const filesBefore = fs.readdirSync(inputDir, { recursive: true }).sort();

    // Verify read_document directly for PPTX, XLSM, PY, C, H, and zero-byte pre-check
    const pptxExtracted = await helperTools.read_document({ path: rel('inputs/folder_a/slides_deck.pptx') });
    assert.ok(pptxExtracted.content.includes('Von Neumann bottleneck'));
    assert.ok(pptxExtracted.content.includes('Instruction Cycle stages'));
    assert.strictEqual(pptxExtracted.structure.slideCount, 2);

    const xlsmExtracted = await helperTools.read_document({ path: rel('inputs/folder_b/macro_budget.xlsm') });
    assert.strictEqual(xlsmExtracted.type, '.xlsm');
    assert.strictEqual(xlsmExtracted.structure.macroEnabled, true);
    assert.ok(xlsmExtracted.content.includes('MacroBudget'));

    const zeroDocxRead = await helperTools.read_document({ path: rel('inputs/folder_a/empty_doc.docx') });
    assert.strictEqual(zeroDocxRead.empty, true);
    assert.strictEqual(zeroDocxRead.size, 0);

    // Build full context snapshot
    const task = makeTask(rel('inputs'), rel('output'));
    const snapshot = await buildContextSnapshot(task, { expectedFolders: [] });
    const byName = (name) => snapshot.files.find((f) => f.name === name);

    // Assertions 1-6: Subject classification & format reading
    assert.strictEqual(byName('data_cleaner.py').detectedSubject, 'Python');
    assert.ok(byName('data_cleaner.py').confidence >= 0.8);
    assert.strictEqual(byName('data_cleaner.py').needsReview, false);

    assert.strictEqual(byName('linked_list.c').detectedSubject, 'C Programming');
    assert.strictEqual(byName('stack_utils.h').detectedSubject, 'C Programming');
    assert.strictEqual(byName('c_pointers_guide.txt').detectedSubject, 'C Programming');

    assert.strictEqual(byName('report_final.txt').detectedSubject, 'COA', 'Generic filename classified as COA from content');
    assert.ok(byName('report_final.txt').confidence >= 0.7);
    assert.strictEqual(byName('slides_deck.pptx').detectedSubject, 'COA');
    assert.strictEqual(byName('slides_deck.pptx').documentType, 'pptx');

    assert.strictEqual(byName('grade_tracker.xlsx').detectedSubject, 'Excel');
    assert.strictEqual(byName('macro_budget.xlsm').detectedSubject, 'Excel');

    assert.strictEqual(byName('calculus_unit.pdf').detectedSubject, 'Mathematics');
    assert.strictEqual(byName('mechanics_review.docx').detectedSubject, 'Physics');
    assert.strictEqual(byName('bio_genetics.docx').detectedSubject, 'Biology');
    assert.strictEqual(byName('chem_lab.txt').detectedSubject, 'Chemistry');
    assert.strictEqual(byName('semester_notes.txt').detectedSubject, 'General Notes');

    // Every classification has all required fields
    for (const file of snapshot.files) {
      assert.ok(typeof file.detectedSubject === 'string' && file.detectedSubject.length > 0, `detectedSubject missing on ${file.path}`);
      assert.ok(typeof file.documentType === 'string' && file.documentType.length > 0, `documentType missing on ${file.path}`);
      assert.ok(typeof file.confidence === 'number' && file.confidence >= 0 && file.confidence <= 1, `confidence out of bounds on ${file.path}`);
      assert.ok(Array.isArray(file.evidence) && file.evidence.length > 0, `evidence missing on ${file.path}`);
      assert.ok(Array.isArray(file.warnings), `warnings missing on ${file.path}`);
      assert.strictEqual(typeof file.needsReview, 'boolean', `needsReview missing on ${file.path}`);
    }

    // Assertions 7-9: Exact SHA-256 duplicates vs non-duplicates
    assert.strictEqual(snapshot.exactDuplicates.length, 1);
    const dupGroup = snapshot.exactDuplicates[0];
    assert.strictEqual(dupGroup.sha256, expectedDupSha);
    assert.strictEqual(dupGroup.fileSize, dupContent.length);
    assert.strictEqual(dupGroup.recommendedHandling, 'review');
    assert.deepStrictEqual(
      [...dupGroup.paths].sort(),
      [rel('inputs/folder_a/py_homework_v1.txt'), rel('inputs/folder_b/python_copy_submitted.txt')].sort()
    );
    // Same filename, different contents -> in duplicateFilenames, NOT in exactDuplicates
    assert.ok(snapshot.duplicateFilenames.some((d) => d.name === 'shared_notes.txt'));
    assert.ok(!dupGroup.paths.some((p) => p.endsWith('shared_notes.txt')));
    // Similar filenames / different sizes -> NOT in exactDuplicates
    assert.ok(!dupGroup.paths.some((p) => p.endsWith('python_lab1.txt') || p.endsWith('python_lab2.txt')));

    // Assertions 10-12: Zero-byte empty files distinguished cleanly before parsers
    for (const emptyName of ['empty_plain.txt', 'empty_doc.docx', 'empty_slides.pptx', 'empty_sheet.pdf']) {
      const f = byName(emptyName);
      assert.strictEqual(f.empty, true, `${emptyName} should be flagged empty`);
      assert.strictEqual(f.corrupted, false, `${emptyName} should not be flagged corrupted`);
      assert.strictEqual(f.detectedSubject, 'Unknown / Needs Review');
      assert.strictEqual(f.confidence, 0);
      assert.strictEqual(f.needsReview, true);
    }
    assert.strictEqual(snapshot.summary.emptyFiles.length, 4);

    // Assertion 13: Corrupted files do not crash scan and are distinguished from empty
    for (const brokenName of ['broken.pdf', 'broken.docx', 'broken.pptx', 'broken.xlsx', 'broken_encoding.py']) {
      const f = byName(brokenName);
      assert.strictEqual(f.corrupted, true, `${brokenName} should be flagged corrupted`);
      assert.strictEqual(f.empty, false, `${brokenName} should not be flagged empty`);
      assert.strictEqual(f.detectedSubject, 'Unknown / Needs Review');
      assert.strictEqual(f.needsReview, true);
    }
    assert.strictEqual(snapshot.summary.corruptedFiles.length, 5);

    // Assertion 14: Unsupported extensions
    assert.strictEqual(byName('diagram.png').format, 'unsupported');
    assert.strictEqual(byName('diagram.png').needsReview, true);
    assert.strictEqual(byName('archive.xyz').format, 'unknown');
    assert.strictEqual(byName('archive.xyz').needsReview, true);

    // Assertion 15: Ambiguity, contradiction, filename-only weakness, and unknown
    assert.strictEqual(byName('mixed_topics.txt').needsReview, true);
    assert.ok(byName('mixed_topics.txt').confidence <= 0.54);
    assert.strictEqual(byName('python_quiz.txt').needsReview, true);
    assert.ok(byName('python_quiz.txt').warnings.some((w) => /conflicts/i.test(w)));
    assert.strictEqual(byName('physics_placeholder.txt').needsReview, true);
    assert.ok(byName('physics_placeholder.txt').confidence <= 0.48);
    assert.strictEqual(byName('misc_9981.txt').detectedSubject, 'Unknown / Needs Review');
    assert.strictEqual(byName('misc_9981.txt').needsReview, true);

    // Assertion 16a: Milestone 2E summary structure
    assert.strictEqual(snapshot.summary.counts.totalScannedFiles, snapshot.files.length);
    assert.ok(snapshot.summary.analyzedFiles.length > 0);
    assert.ok(snapshot.summary.emptyFiles.length === 4);
    assert.ok(snapshot.summary.corruptedFiles.length === 5);
    assert.ok(snapshot.summary.unsupportedFiles.length >= 2);
    assert.strictEqual(snapshot.summary.exactDuplicates.length, 1);
    assert.ok(snapshot.summary.subjectDistribution['Python'] >= 3);
    assert.ok(snapshot.summary.subjectDistribution['C Programming'] >= 3);
    assert.ok(snapshot.summary.reviewRequiredFiles.length >= 10);

    // Assertion 16b: File disappearing during analysis does not crash
    const vanishPath = path.join(folderA, 'vanishing.txt');
    fs.writeFileSync(vanishPath, 'COA pipeline alu cache');
    const vanishSnapshot = await analyzeDocuments(
      {
        files: [classifyFile({ path: rel('inputs/folder_a/vanishing.txt'), name: 'vanishing.txt', extension: '.txt', size: 22 })],
        warnings: []
      },
      (() => {
        fs.unlinkSync(vanishPath);
        return task;
      })()
    );
    assert.ok(vanishSnapshot.warnings.some((w) => w.code === 'FILE_DISAPPEARED'));

    // Ensure scan + classification never created, deleted, or moved input files
    const filesAfter = fs.readdirSync(inputDir, { recursive: true }).sort();
    assert.deepStrictEqual(filesAfter, filesBefore);

    console.log('Milestone 2 document understanding, classification, SHA-256 duplicates, and error resilience verification passed (tests 1-16).');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
