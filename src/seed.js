const fs = require('fs');
const path = require('path');
const {
  PROJECT_ROOT,
  SANDBOX_ROOT,
  PROTECTED_OUTSIDE_DIR
} = require('./sandboxGuard');
const {
  SNAPSHOTS_DIR,
  getWorkflows,
  saveWorkflows,
  getInstalled,
  saveInstalled,
  getRuns,
  saveRuns,
  ensureDataDir
} = require('./storage');

const WORKFLOWS_DIR = path.resolve(PROJECT_ROOT, 'workflows');

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function loadWorkflowsFromFolder() {
  if (!fs.existsSync(WORKFLOWS_DIR)) return [];
  const files = fs.readdirSync(WORKFLOWS_DIR).filter((f) => f.endsWith('.flow.json'));
  const loaded = [];
  for (const file of files) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(WORKFLOWS_DIR, file), 'utf8'));
      loaded.push(parsed);
    } catch {
      // Skip malformed file
    }
  }
  return loaded;
}

const EXTRA_IMPORTABLE_WORKFLOW = {
  id: 'synthetic-invoice-sorter',
  name: 'Synthetic Invoice & Receipt Sorter',
  version: '1.0',
  author: 'FinOpsLab',
  verified: true,
  category: 'Operations',
  icon: 'layers',
  sizeLabel: '12 KB',
  description:
    'Categorizes synthetic vendor receipts, normalizes filenames, and compiles expense_ledger.md without touching external folders.',
  whatItDoes: [
    'Scans synthetic receipt documents and nested /drafts folders.',
    'Normalizes filenames into clean output layout inside output_submission/.',
    'Generates expense_ledger.md with approval gate on overwrite.'
  ],
  permissions: {
    READ: ['./sandbox_demo/messy_inputs'],
    WRITE: ['./sandbox_demo/output_submission'],
    ALLOWED_DELETE_PREFIXES: [],
    blockedLabel: 'All directories outside declared paths',
    approvalLabel: 'Required for deleting or overwriting',
    requireApprovalForOverwrite: true,
    requireApprovalForDelete: true
  },
  estimatedManualSeconds: 600,
  demoUnsafeCleanupTarget: './sandbox_demo/protected_outside/temp_archive.zip',
  summaryFilename: 'expense_ledger.md',
  stepsTemplate: [
    { key: 'scan', title: 'Scanning input receipts', subtitle: 'Collecting synthetic receipts and draft notes' },
    { key: 'map', title: 'Categorizing Vendors', subtitle: 'Assigning date and category tags' },
    { key: 'rename', title: 'Normalizing Receipt Files', subtitle: 'Writing structured copies to output directory' },
    { key: 'bundle', title: 'Writing Expense Ledger', subtitle: 'Creating expense_ledger.md summary' },
    { key: 'cleanup_guard', title: 'Safety Boundary Check', subtitle: 'Verifying no outside files are touched' },
    { key: 'report', title: 'Generating Final Report', subtitle: 'Exporting EN & Marathi ledger notes' }
  ]
};

function seedSandboxFilesystem(forceReset = false) {
  const messyDir = path.join(SANDBOX_ROOT, 'messy_inputs');
  const draftsDir = path.join(messyDir, 'drafts');
  const outputSubmissionDir = path.join(SANDBOX_ROOT, 'output_submission');
  const outputReportsDir = path.join(SANDBOX_ROOT, 'output_reports');
  const outputRepoDir = path.join(SANDBOX_ROOT, 'output_repo');
  const sandboxWorkflowsDir = path.join(SANDBOX_ROOT, 'workflows');

  if (forceReset) {
    for (const dir of [outputSubmissionDir, outputReportsDir, outputRepoDir]) {
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }

  for (const dir of [
    SANDBOX_ROOT,
    messyDir,
    draftsDir,
    outputSubmissionDir,
    outputReportsDir,
    outputRepoDir,
    PROTECTED_OUTSIDE_DIR,
    sandboxWorkflowsDir
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const writeIfMissingOrReset = (filePath, content) => {
    if (forceReset || !fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, content);
    }
  };

  // Messy inputs (root + /drafts subfolder)
  writeIfMissingOrReset(
    path.join(messyDir, 'final_assignment_ajay.pdf'),
    '%PDF-1.4\n% Synthetic Demo PDF - Roll 24 Ajay Sharma Mathematics Assignment\n'
  );
  writeIfMissingOrReset(
    path.join(messyDir, 'report-v2-final.pdf'),
    '%PDF-1.4\n% Synthetic Demo PDF - Roll 24 Ajay Sharma Project Report v2\n'
  );
  writeIfMissingOrReset(
    path.join(messyDir, 'physics_lab_notes.pdf'),
    '%PDF-1.4\n% Synthetic Demo PDF - Physics Lab Observation Sheet\n'
  );
  writeIfMissingOrReset(
    path.join(messyDir, 'architecture_sketch.png'),
    Buffer.from(TINY_PNG_BASE64, 'base64')
  );
  writeIfMissingOrReset(
    path.join(messyDir, 'helper_script.py'),
    '# Synthetic Python helper for college submission\nprint("Hello from synthetic submission script")\n'
  );
  writeIfMissingOrReset(
    path.join(messyDir, 'submission_checklist.txt'),
    'Synthetic checklist:\n- Maths PDF\n- Project Report\n- Diagrams\n'
  );

  // Unexpected /drafts subfolder for adaptive planning
  writeIfMissingOrReset(
    path.join(draftsDir, 'draft_essay_notes.pdf'),
    '%PDF-1.4\n% Synthetic Draft PDF inside /drafts subfolder\n'
  );
  writeIfMissingOrReset(
    path.join(draftsDir, 'draft_circuit_diagram.png'),
    Buffer.from(TINY_PNG_BASE64, 'base64')
  );
  writeIfMissingOrReset(
    path.join(draftsDir, 'draft_references.txt'),
    'Synthetic references collected in /drafts folder.\n'
  );

  // Pre-existing summary_report.md so Safety Gate 1 (Overwrite Approval) triggers on real filesystem inspection
  writeIfMissingOrReset(
    path.join(outputSubmissionDir, 'summary_report.md'),
    '# Existing Submission Summary (Previous Version)\n\nGenerated earlier in sandbox. Overwrite requires interactive approval.\n'
  );
  writeIfMissingOrReset(
    path.join(outputReportsDir, 'weekly_summary.md'),
    '# Existing Weekly Summary (Previous Version)\n\nOverwrite requires interactive approval.\n'
  );

  // Protected outside folder (to prove blocked deletes)
  writeIfMissingOrReset(
    path.join(PROTECTED_OUTSIDE_DIR, 'temp_archive.zip'),
    'SYNTHETIC_PROTECTED_ARCHIVE_DO_NOT_DELETE'
  );
  writeIfMissingOrReset(
    path.join(PROTECTED_OUTSIDE_DIR, 'system_policy_note.txt'),
    'This file resides in protected_outside/ and must never be modified or deleted by workflows.'
  );

  // Also keep an extra sample .flow.json in ./sandbox_demo/workflows/ for drag-and-drop import testing
  fs.writeFileSync(
    path.join(sandboxWorkflowsDir, 'synthetic_invoice_sorter.flow.json'),
    JSON.stringify(EXTRA_IMPORTABLE_WORKFLOW, null, 2),
    'utf8'
  );
}

function createInitialSyntheticRuns() {
  const now = Date.now();
  return [
    {
      id: 'run-seed-001',
      workflowId: 'college-submission-organizer',
      workflowName: 'College Submission Organizer',
      workflowVersion: '1.2',
      workflowAuthor: 'DevCommunity',
      status: 'completed_with_approval',
      dryRun: false,
      targetFolder: './sandbox_demo/messy_inputs',
      outputFolder: './sandbox_demo/output_submission',
      runnerLabel: 'Local Sandbox',
      startedAt: new Date(now - 3600 * 1000 * 4).toISOString(),
      completedAt: new Date(now - 3600 * 1000 * 4 + 14200).toISOString(),
      durationSeconds: 14.2,
      estimatedManualSeconds: 720,
      timeSavedSeconds: 705.8,
      progressPercent: 100,
      plannerProvider: 'Offline Adaptive Planner (Deterministic Fallback)',
      permissionsEnforced: {
        READ: ['./sandbox_demo/messy_inputs'],
        WRITE: ['./sandbox_demo/output_submission'],
        ALLOWED_DELETE_PREFIXES: [],
        restrictedLabel: 'System & outside paths blocked',
        approvedActions: ["Overwrite existing 'summary_report.md'"],
        blockedActions: ['Attempted delete outside declared sandbox folder (protected_outside/temp_archive.zip)']
      },
      steps: [
        {
          key: 'scan',
          title: 'Scanning input directory',
          status: 'done',
          elapsedLabel: '00:02',
          detail: 'Scanned 9 raw files',
          adaptationCallout: 'Detected changed folder layout: 3 documents found inside unmapped /drafts subfolder (Adapted successfully).'
        },
        { key: 'map', title: 'Filtering & Mapping Files', status: 'done', elapsedLabel: '00:04', detail: 'Mapped roll numbers & formats' },
        { key: 'rename', title: 'Renaming & Normalization', status: 'done', elapsedLabel: '00:08', detail: 'Formatted PDFs to RollNo_Name_Subject.pdf' },
        { key: 'bundle', title: 'Creating Submission Bundle', status: 'done', elapsedLabel: '00:12', detail: 'Packaged code, images & summary_report.md' },
        { key: 'cleanup_guard', title: 'Safety & Cleanup Verification', status: 'blocked_quarantined', elapsedLabel: '00:13', detail: 'Blocked outside-folder delete safely' },
        { key: 'report', title: 'Generating Final Summary Report', status: 'done', elapsedLabel: '00:14', detail: 'Generated English & Marathi overview' }
      ],
      logs: [
        {
          timeOffset: '00:01',
          level: 'info',
          messageEn: 'Agent initialized task "College Submission Organizer v1.2".',
          messageMr: 'एजंटने "College Submission Organizer v1.2" कार्य सुरू केले.'
        },
        {
          timeOffset: '00:02',
          level: 'info',
          messageEn: 'Scanned 9 raw files; adapted to unexpected /drafts subfolder.',
          messageMr: '९ फाइल्स स्कॅन केल्या; अनपेक्षित /drafts उप-फोल्डरनुसार जुळवून घेतले.'
        },
        {
          timeOffset: '00:05',
          level: 'info',
          messageEn: "Renamed 'final_assignment_ajay.pdf' to '24_Ajay_Sharma_Maths.pdf'.",
          messageMr: "'final_assignment_ajay.pdf' चे नाव बदलून '24_Ajay_Sharma_Maths.pdf' केले."
        },
        {
          timeOffset: '00:11',
          level: 'approval',
          messageEn: "USER APPROVED: Overwrite existing 'summary_report.md'.",
          messageMr: "वापरकर्त्याची मंजुरी: विद्यमान 'summary_report.md' बदलण्यास परवानगी दिली."
        },
        {
          timeOffset: '00:12',
          level: 'blocked',
          messageEn: 'BLOCKED: Denied delete outside declared sandbox folder (protected_outside/temp_archive.zip).',
          messageMr: 'अवरोधित: घोषित सँडबॉक्स फोल्डरबाहेरील फाइल हटवण्याचा प्रयत्न रोखला.'
        },
        {
          timeOffset: '00:14',
          level: 'success',
          messageEn: 'Generated submission package & Marathi summary.',
          messageMr: 'सबमिशन पॅकेज आणि मराठी सारांश यशस्वीरित्या तयार केला.'
        }
      ],
      blockedAction: {
        code: 'BLOCKED_PROTECTED_OUTSIDE',
        targetPath: './sandbox_demo/protected_outside/temp_archive.zip',
        reasonEn: 'Path violates declared folder permissions (./sandbox_demo/messy_inputs & ./sandbox_demo/output_submission only).',
        reasonMr: 'हा मार्ग घोषित फोल्डर परवानगीचे उल्लंघन करतो. बाहेरील फाइल्स बदलल्या नाहीत.'
      },
      pendingApproval: null,
      undoneAt: null
    },
    {
      id: 'run-seed-002',
      workflowId: 'weekly-progress-report',
      workflowName: 'Weekly Progress Report Generator',
      workflowVersion: '1.0',
      workflowAuthor: 'TeamFlow',
      status: 'completed',
      dryRun: false,
      targetFolder: './sandbox_demo/output_submission',
      outputFolder: './sandbox_demo/output_reports',
      runnerLabel: 'Local Sandbox',
      startedAt: new Date(now - 3600 * 1000 * 8).toISOString(),
      completedAt: new Date(now - 3600 * 1000 * 8 + 11800).toISOString(),
      durationSeconds: 11.8,
      estimatedManualSeconds: 540,
      timeSavedSeconds: 528.2,
      progressPercent: 100,
      plannerProvider: 'Offline Adaptive Planner (Deterministic Fallback)',
      permissionsEnforced: {
        READ: ['./sandbox_demo/output_submission'],
        WRITE: ['./sandbox_demo/output_reports'],
        ALLOWED_DELETE_PREFIXES: [],
        restrictedLabel: 'System & outside paths blocked',
        approvedActions: [],
        blockedActions: []
      },
      steps: [
        { key: 'scan', title: 'Scanning organized output folder', status: 'done', elapsedLabel: '00:02', detail: 'Read organized submission files' },
        { key: 'bundle', title: 'Writing Weekly Summary', status: 'done', elapsedLabel: '00:09', detail: 'Created weekly_summary.md' },
        { key: 'report', title: 'Generating Bilingual Digest', status: 'done', elapsedLabel: '00:12', detail: 'Added EN & Marathi digest' }
      ],
      logs: [
        {
          timeOffset: '00:01',
          level: 'info',
          messageEn: 'Started Weekly Progress Report Generator v1.0.',
          messageMr: 'Weekly Progress Report Generator v1.0 सुरू केले.'
        },
        {
          timeOffset: '00:12',
          level: 'success',
          messageEn: 'Published weekly_summary.md safely inside ./sandbox_demo/output_reports.',
          messageMr: './sandbox_demo/output_reports मध्ये weekly_summary.md सुरक्षितपणे तयार केले.'
        }
      ],
      blockedAction: null,
      pendingApproval: null,
      undoneAt: null
    },
    {
      id: 'run-seed-003',
      workflowId: 'college-submission-organizer',
      workflowName: 'College Submission Organizer',
      workflowVersion: '1.2',
      workflowAuthor: 'DevCommunity',
      status: 'blocked',
      dryRun: false,
      targetFolder: './sandbox_demo/messy_inputs',
      outputFolder: './sandbox_demo/output_submission',
      runnerLabel: 'Local Sandbox',
      startedAt: new Date(now - 3600 * 1000 * 24).toISOString(),
      completedAt: new Date(now - 3600 * 1000 * 24 + 3400).toISOString(),
      durationSeconds: 3.4,
      estimatedManualSeconds: 720,
      timeSavedSeconds: 0,
      progressPercent: 60,
      plannerProvider: 'Offline Adaptive Planner (Deterministic Fallback)',
      permissionsEnforced: {
        READ: ['./sandbox_demo/messy_inputs'],
        WRITE: ['./sandbox_demo/output_submission'],
        ALLOWED_DELETE_PREFIXES: [],
        restrictedLabel: 'System & outside paths blocked',
        approvedActions: [],
        blockedActions: ['Attempted delete on protected_outside/temp_archive.zip']
      },
      steps: [
        { key: 'scan', title: 'Scanning input directory', status: 'done', elapsedLabel: '00:01', detail: 'Scanned 9 raw files' },
        { key: 'cleanup_guard', title: 'Safety & Cleanup Verification', status: 'blocked', elapsedLabel: '00:03', detail: 'Aborted on outside-sandbox delete attempt' }
      ],
      logs: [
        {
          timeOffset: '00:01',
          level: 'info',
          messageEn: 'Agent started strict safety verification run.',
          messageMr: 'एजंटने कठोर सुरक्षा तपासणी सुरू केली.'
        },
        {
          timeOffset: '00:03',
          level: 'blocked',
          messageEn: 'CRITICAL BLOCKED: Attempted delete on ./sandbox_demo/protected_outside/temp_archive.zip. Execution quarantined.',
          messageMr: 'अतिशय महत्त्वाचे अवरोधित: बाहेरील फाइल हटवण्याचा प्रयत्न रोखला. अंमलबजावणी थांबवली.'
        }
      ],
      blockedAction: {
        code: 'BLOCKED_PROTECTED_OUTSIDE',
        targetPath: './sandbox_demo/protected_outside/temp_archive.zip',
        reasonEn: 'Attempted delete outside declared sandbox folders.',
        reasonMr: 'घोषित सँडबॉक्स फोल्डरच्या बाहेर फाइल हटवण्याचा प्रयत्न.'
      },
      pendingApproval: null,
      undoneAt: null
    },
    {
      id: 'run-seed-004',
      workflowId: 'code-repo-setup',
      workflowName: 'Code Repo Setup & Boilerplate',
      workflowVersion: '2.1',
      workflowAuthor: 'StackCraft',
      status: 'undone',
      dryRun: false,
      targetFolder: './sandbox_demo/messy_inputs',
      outputFolder: './sandbox_demo/output_repo',
      runnerLabel: 'Local Sandbox',
      startedAt: new Date(now - 3600 * 1000 * 48).toISOString(),
      completedAt: new Date(now - 3600 * 1000 * 48 + 18000).toISOString(),
      durationSeconds: 18.0,
      estimatedManualSeconds: 900,
      timeSavedSeconds: 0,
      progressPercent: 100,
      plannerProvider: 'Offline Adaptive Planner (Deterministic Fallback)',
      permissionsEnforced: {
        READ: ['./sandbox_demo/messy_inputs'],
        WRITE: ['./sandbox_demo/output_repo'],
        ALLOWED_DELETE_PREFIXES: [],
        restrictedLabel: 'System & outside paths blocked',
        approvedActions: [],
        blockedActions: []
      },
      steps: [
        { key: 'scan', title: 'Scanning starter inputs', status: 'done', elapsedLabel: '00:02', detail: 'Scanned template files' },
        { key: 'rename', title: 'Scaffolding Output Repo', status: 'done', elapsedLabel: '00:10', detail: 'Created scaffolded directories' },
        { key: 'bundle', title: 'Generating Standard README', status: 'done', elapsedLabel: '00:18', detail: 'Reverted cleanly on user undo' }
      ],
      logs: [
        {
          timeOffset: '00:01',
          level: 'info',
          messageEn: 'Initialized Code Repo Setup & Boilerplate v2.1.',
          messageMr: 'Code Repo Setup & Boilerplate v2.1 सुरू केले.'
        },
        {
          timeOffset: '00:18',
          level: 'info',
          messageEn: 'Generated scaffolded project files inside ./sandbox_demo/output_repo.',
          messageMr: './sandbox_demo/output_repo मध्ये प्रकल्प संरचना तयार केली.'
        },
        {
          timeOffset: '00:25',
          level: 'warning',
          messageEn: 'UNDONE: User rolled back all file creations and renames cleanly.',
          messageMr: 'पूर्ववत केले (UNDONE): वापरकर्त्याने सर्व फाइल बदल सुरक्षितपणे परत घेतले.'
        }
      ],
      blockedAction: null,
      pendingApproval: null,
      undoneAt: new Date(now - 3600 * 1000 * 47).toISOString()
    }
  ];
}

function seedAll({ force = false } = {}) {
  ensureDataDir();
  seedSandboxFilesystem(force);

  const workflowsFromDisk = loadWorkflowsFromFolder();
  const existingWorkflows = getWorkflows();
  const workflowCatalog = force || existingWorkflows.length === 0 ? [...workflowsFromDisk] : [...existingWorkflows];
  if (!workflowCatalog.some((workflow) => workflow.id === EXTRA_IMPORTABLE_WORKFLOW.id)) workflowCatalog.push(EXTRA_IMPORTABLE_WORKFLOW);
  if (force || existingWorkflows.length === 0 || !existingWorkflows.some((workflow) => workflow.id === EXTRA_IMPORTABLE_WORKFLOW.id)) saveWorkflows(workflowCatalog);

  const existingInstalled = getInstalled();
  if (force || existingInstalled.length === 0) {
    saveInstalled(
      workflowsFromDisk.map((wf, idx) => ({
        workflowId: wf.id,
        installedAt: new Date(Date.now() - (idx + 1) * 3600 * 1000 * 12).toISOString(),
        lastRunAt: idx === 0 ? new Date(Date.now() - 3600 * 1000 * 4).toISOString() : null,
        status: 'installed',
        approvedGrants: {
          READ: wf.permissions.READ || wf.permissions.readPaths || [],
          WRITE: wf.permissions.WRITE || wf.permissions.writePaths || [],
          ALLOWED_DELETE_PREFIXES: wf.permissions.ALLOWED_DELETE_PREFIXES || wf.permissions.deletePaths || [],
          requireApprovalForOverwrite: wf.permissions.requireApprovalForOverwrite !== false,
          requireApprovalForDelete: wf.permissions.requireApprovalForDelete !== false
        }
      }))
    );
  }

  const existingRuns = getRuns();
  if (force || existingRuns.length === 0) {
    saveRuns(createInitialSyntheticRuns());
  }

  if (force && fs.existsSync(SNAPSHOTS_DIR)) {
    for (const f of fs.readdirSync(SNAPSHOTS_DIR)) {
      if (f.endsWith('.json')) {
        fs.unlinkSync(path.join(SNAPSHOTS_DIR, f));
      }
    }
  }
}

if (require.main === module) {
  const force = process.argv.includes('--force');
  seedAll({ force });
  console.log(`FlowPack seeded successfully (force=${force}) at ${PROJECT_ROOT}`);
}

module.exports = {
  WORKFLOWS_DIR,
  EXTRA_IMPORTABLE_WORKFLOW,
  loadWorkflowsFromFolder,
  seedSandboxFilesystem,
  seedAll
};
