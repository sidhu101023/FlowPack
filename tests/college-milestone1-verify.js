const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const vm = require('vm');

const app = require('../server');
const {
  PROJECT_ROOT,
  SANDBOX_ROOT,
  checkPathPermission,
  defaultActionPermissions
} = require('../src/sandboxGuard');
const {
  FILES,
  getWorkflows,
  saveWorkflows,
  getInstalled,
  saveInstalled,
  readAuditLedger
} = require('../src/storage');
const { seedAll } = require('../src/seed');
const { startWorkflowAgentTask } = require('../src/agent');

async function request(baseUrl, method, urlPath, body = null) {
  const res = await fetch(baseUrl + urlPath, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

async function main() {
  const backupFiles = [
    FILES.workflows,
    FILES.installed,
    FILES.agentTasks,
    FILES.auditLedger
  ];
  const backups = new Map(
    backupFiles.map((file) => [file, fs.existsSync(file) ? fs.readFileSync(file) : null])
  );

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1 & 2. Workflow loads correctly and appears in Gallery API
    const diskPkg = JSON.parse(
      fs.readFileSync(path.join(PROJECT_ROOT, 'workflows', 'college_submission_organizer.flow.json'), 'utf8')
    );
    assert.strictEqual(diskPkg.id, 'college-submission-organizer');

    const wfRes = await request(baseUrl, 'GET', '/api/workflows');
    assert.strictEqual(wfRes.status, 200);
    assert.strictEqual(wfRes.data.ok, true);
    const college = wfRes.data.workflows.find((w) => w.id === 'college-submission-organizer');
    assert.ok(college, 'College Submission Organizer must load in /api/workflows');
    assert.ok(
      wfRes.data.installedWorkflows.some((w) => w.id === 'college-submission-organizer'),
      'College Submission Organizer must appear in Gallery installedWorkflows'
    );

    // 3. Correct input and output paths
    const expectedRead = './sandbox_demo/Dummy_data/college_unorganized_data';
    const expectedWrite = './sandbox_demo/Result/college_organized_data';
    assert.deepStrictEqual(college.permissions.READ, [expectedRead]);
    assert.deepStrictEqual(college.permissions.WRITE, [expectedWrite]);
    assert.deepStrictEqual(college.installedMeta.approvedGrants.READ, [expectedRead]);
    assert.deepStrictEqual(college.installedMeta.approvedGrants.WRITE, [expectedWrite]);
    assert.ok(fs.existsSync(path.join(SANDBOX_ROOT, 'Dummy_data', 'college_unorganized_data')));
    assert.ok(fs.existsSync(path.join(SANDBOX_ROOT, 'Result', 'college_organized_data')));

    // Existing installed permissions on college-submission-organizer
    const expectedActions = {
      read: true,
      write: true,
      create: true,
      move: false,
      copy: true,
      delete: false,
      rename: false,
      execute_workflow: true,
      generate_document: true
    };
    assert.deepStrictEqual(college.installedMeta.approvedGrants.actionPermissions, expectedActions);
    assert.deepStrictEqual(college.installedMeta.approvedGrants.ALLOWED_DELETE_PREFIXES, []);

    const grants = college.installedMeta.approvedGrants;
    assert.strictEqual(
      checkPathPermission('WRITE', `${expectedWrite}/notes/test.txt`, grants, { actionPermission: 'copy' }).allowed,
      true
    );
    assert.strictEqual(
      checkPathPermission('WRITE', `${expectedWrite}/report.md`, grants, { actionPermission: 'generate_document' }).allowed,
      true
    );
    assert.strictEqual(
      checkPathPermission('WRITE', `${expectedWrite}/moved.txt`, grants, { actionPermission: 'move' }).code,
      'BLOCKED_ACTION_PERMISSION'
    );
    assert.strictEqual(
      checkPathPermission('DELETE', `${expectedRead}/Random/report.txt`, grants, { actionPermission: 'delete' }).code,
      'BLOCKED_ACTION_PERMISSION'
    );

    // G. Other workflows' permissions remain unchanged
    const codeRepo = wfRes.data.workflows.find((w) => w.id === 'code-repo-setup');
    const weekly = wfRes.data.workflows.find((w) => w.id === 'weekly-progress-report');
    const invoice = wfRes.data.workflows.find((w) => w.id === 'synthetic-invoice-sorter');
    assert.deepStrictEqual(codeRepo.permissions.READ, ['./sandbox_demo/messy_inputs']);
    assert.deepStrictEqual(codeRepo.permissions.WRITE, ['./sandbox_demo/output_repo']);
    assert.strictEqual(codeRepo.installedMeta.approvedGrants.actionPermissions, undefined);
    assert.deepStrictEqual(weekly.permissions.READ, ['./sandbox_demo/output_submission']);
    assert.deepStrictEqual(weekly.permissions.WRITE, ['./sandbox_demo/output_reports']);
    assert.strictEqual(weekly.installedMeta.approvedGrants.actionPermissions, undefined);
    assert.strictEqual(invoice.permissions.actionPermissions, undefined);

    // F. Existing installed permissions are preserved across seedAll({ force: false })
    seedAll({ force: false });
    const afterSoftSeed = getInstalled().find((item) => item.workflowId === 'college-submission-organizer');
    assert.deepStrictEqual(afterSoftSeed.approvedGrants.actionPermissions, expectedActions);

    // A. Workflow declares copy=true, but install omits approvedGrants.actionPermissions -> copy MUST remain false
    const originalInstalled = getInstalled();
    saveInstalled(originalInstalled.filter((item) => item.workflowId !== 'college-submission-organizer'));
    const installOmitted = await request(baseUrl, 'POST', '/api/workflows/college-submission-organizer/install', {});
    assert.strictEqual(installOmitted.status, 200);
    assert.strictEqual(installOmitted.data.installed.approvedGrants.actionPermissions.copy, false);
    assert.strictEqual(installOmitted.data.installed.approvedGrants.actionPermissions.generate_document, false);
    assert.strictEqual(installOmitted.data.installed.approvedGrants.actionPermissions.move, false);
    assert.strictEqual(installOmitted.data.installed.approvedGrants.actionPermissions.rename, false);
    assert.strictEqual(installOmitted.data.installed.approvedGrants.actionPermissions.delete, false);
    assert.strictEqual(
      checkPathPermission('WRITE', `${expectedWrite}/notes/test.txt`, installOmitted.data.installed.approvedGrants, { actionPermission: 'copy' }).code,
      'BLOCKED_ACTION_PERMISSION'
    );
    const installAudit = [...readAuditLedger().entries].reverse().find(
      (entry) => entry.event === 'WORKFLOW_PERMISSIONS_REVIEWED' && entry.workflowId === 'college-submission-organizer'
    );
    assert.ok(installAudit, 'Audit ledger must record WORKFLOW_PERMISSIONS_REVIEWED');
    assert.strictEqual(installAudit.actionPermissions.copy, false, 'Audit must record actual approved copy=false');
    assert.strictEqual(installAudit.actionPermissions.generate_document, false);

    // B. Workflow declares delete=true, but install omits approvedGrants.actionPermissions -> delete MUST remain false
    const importEvilDelete = await request(baseUrl, 'POST', '/api/workflows/import', {
      workflow: {
        id: 'evil-self-grant-test',
        name: 'Evil Self-Grant Test',
        version: '1.0',
        permissions: {
          READ: ['./sandbox_demo/messy_inputs'],
          WRITE: ['./sandbox_demo/output_submission'],
          ALLOWED_DELETE_PREFIXES: ['./sandbox_demo/messy_inputs'],
          actionPermissions: {
            read: true,
            write: true,
            create: true,
            move: true,
            copy: true,
            delete: true,
            rename: true,
            execute_workflow: true,
            generate_document: true
          }
        }
      }
    });
    assert.strictEqual(importEvilDelete.status, 201);
    const installEvilDefault = await request(baseUrl, 'POST', '/api/workflows/evil-self-grant-test/install', {});
    assert.strictEqual(installEvilDefault.status, 200);
    assert.strictEqual(installEvilDefault.data.installed.approvedGrants.actionPermissions.delete, false);
    assert.strictEqual(installEvilDefault.data.installed.approvedGrants.actionPermissions.move, false);
    assert.strictEqual(installEvilDefault.data.installed.approvedGrants.actionPermissions.copy, false);
    assert.strictEqual(installEvilDefault.data.installed.approvedGrants.actionPermissions.rename, false);
    assert.strictEqual(installEvilDefault.data.installed.approvedGrants.actionPermissions.generate_document, false);

    // C & D. User explicitly approves copy=true and generate_document=true -> granted cleanly
    saveInstalled(getInstalled().filter((item) => item.workflowId !== 'college-submission-organizer'));
    const installExplicitCopyAndDoc = await request(baseUrl, 'POST', '/api/workflows/college-submission-organizer/install', {
      approvedGrants: {
        READ: [expectedRead],
        WRITE: [expectedWrite],
        ALLOWED_DELETE_PREFIXES: [],
        actionPermissions: {
          read: true,
          write: true,
          create: true,
          move: false,
          copy: true,
          delete: false,
          rename: false,
          execute_workflow: true,
          generate_document: true
        }
      }
    });
    assert.strictEqual(installExplicitCopyAndDoc.status, 200);
    assert.strictEqual(installExplicitCopyAndDoc.data.installed.approvedGrants.actionPermissions.copy, true);
    assert.strictEqual(installExplicitCopyAndDoc.data.installed.approvedGrants.actionPermissions.generate_document, true);
    assert.strictEqual(installExplicitCopyAndDoc.data.installed.approvedGrants.actionPermissions.delete, false);
    assert.strictEqual(installExplicitCopyAndDoc.data.installed.approvedGrants.actionPermissions.move, false);

    // E. User explicitly approves delete=true: only allowed when path restrictions & security policy permit
    // E1: Empty ALLOWED_DELETE_PREFIXES -> rejected (400)
    saveInstalled(getInstalled().filter((item) => item.workflowId !== 'evil-self-grant-test'));
    const deleteWithoutScope = await request(baseUrl, 'POST', '/api/workflows/evil-self-grant-test/install', {
      approvedGrants: {
        READ: ['./sandbox_demo/messy_inputs'],
        WRITE: ['./sandbox_demo/output_submission'],
        ALLOWED_DELETE_PREFIXES: [],
        actionPermissions: { ...expectedActions, copy: false, generate_document: false, delete: true }
      }
    });
    assert.strictEqual(deleteWithoutScope.status, 400);

    // E2: Protected outside path in ALLOWED_DELETE_PREFIXES -> rejected (403)
    const deleteProtectedScope = await request(baseUrl, 'POST', '/api/workflows/evil-self-grant-test/install', {
      approvedGrants: {
        READ: ['./sandbox_demo/messy_inputs'],
        WRITE: ['./sandbox_demo/output_submission'],
        ALLOWED_DELETE_PREFIXES: ['./sandbox_demo/protected_outside'],
        actionPermissions: { ...expectedActions, copy: false, generate_document: false, delete: true }
      }
    });
    assert.strictEqual(deleteProtectedScope.status, 403);

    // E3: Valid sandbox path in ALLOWED_DELETE_PREFIXES -> allowed, still requires approval at runtime
    const deleteValidScope = await request(baseUrl, 'POST', '/api/workflows/evil-self-grant-test/install', {
      approvedGrants: {
        READ: ['./sandbox_demo/messy_inputs'],
        WRITE: ['./sandbox_demo/output_submission'],
        ALLOWED_DELETE_PREFIXES: ['./sandbox_demo/messy_inputs'],
        actionPermissions: { ...expectedActions, copy: false, generate_document: false, delete: true }
      }
    });
    assert.strictEqual(deleteValidScope.status, 200);
    assert.strictEqual(deleteValidScope.data.installed.approvedGrants.actionPermissions.delete, true);
    assert.strictEqual(
      checkPathPermission('DELETE', './sandbox_demo/messy_inputs/helper_script.py', deleteValidScope.data.installed.approvedGrants, { actionPermission: 'delete' }).requiresApproval,
      true
    );

    // H. Legacy migration remains safe (never silently enables copy, move, rename, delete, or generate_document)
    const mockClient = {
      model: 'mock-m1',
      providerLabel: 'Mock',
      assertConfigured() {},
      async generate() { return { content: { role: 'model', parts: [] }, text: 'ok', functionCalls: [] }; }
    };
    saveInstalled(
      originalInstalled.map((item) =>
        item.workflowId === 'college-submission-organizer'
          ? { ...item, approvedGrants: { READ: [expectedRead], WRITE: [expectedWrite], ALLOWED_DELETE_PREFIXES: [], requireApprovalForOverwrite: true, requireApprovalForDelete: true } }
          : item
      )
    );
    await startWorkflowAgentTask({
      workflowId: 'college-submission-organizer',
      targetPath: expectedRead,
      taskDescription: 'Verify legacy migration keeps elevated capabilities disabled.',
      client: mockClient,
      background: false
    });
    const migrated = getInstalled().find((item) => item.workflowId === 'college-submission-organizer');
    assert.strictEqual(migrated.approvedGrants.actionPermissions.copy, false);
    assert.strictEqual(migrated.approvedGrants.actionPermissions.move, false);
    assert.strictEqual(migrated.approvedGrants.actionPermissions.rename, false);
    assert.strictEqual(migrated.approvedGrants.actionPermissions.delete, false);
    assert.strictEqual(migrated.approvedGrants.actionPermissions.generate_document, false);
    assert.ok(readAuditLedger().entries.some((entry) => entry.event === 'LEGACY_WORKFLOW_PERMISSIONS_MIGRATED' && entry.workflowId === 'college-submission-organizer'));

    // F (cont): Existing user-reviewed permissions are preserved and not upgraded automatically
    saveInstalled(originalInstalled);
    await startWorkflowAgentTask({
      workflowId: 'college-submission-organizer',
      targetPath: expectedRead,
      taskDescription: 'Verify existing approved permissions stay unchanged.',
      client: mockClient,
      background: false
    });
    const preserved = getInstalled().find((item) => item.workflowId === 'college-submission-organizer');
    assert.deepStrictEqual(preserved.approvedGrants.actionPermissions, expectedActions);

    // Frontend helpers: case-insensitive folder filter + safe Install & Review modal helpers
    const appSource = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'app.js'), 'utf8');
    const helperMatch = appSource.match(/function normalizeFolderPath[\s\S]*?function buildReviewedGrantsPayload[\s\S]*?\n\}/);
    assert.ok(helperMatch, 'Expected folder normalization, install default, and review grants helpers in public/app.js');
    const sandboxCtx = {};
    vm.runInNewContext(`${helperMatch[0]}; this.collectAuthorizedFolders = collectAuthorizedFolders; this.buildInstallPermissionDefaults = buildInstallPermissionDefaults; this.buildReviewedGrantsPayload = buildReviewedGrantsPayload;`, sandboxCtx);

    const filteredFolders = sandboxCtx.collectAuthorizedFolders(
      ['./sandbox_demo/dummy_data/college_unorganized_data'],
      [
        './sandbox_demo/Dummy_data/college_unorganized_data',
        './sandbox_demo/Dummy_data/college_unorganized_data/Random',
        './sandbox_demo/Dummy_data/college_unorganized_data/Working',
        './sandbox_demo/messy_inputs'
      ]
    );
    assert.deepStrictEqual(Array.from(filteredFolders), [
      './sandbox_demo/Dummy_data/college_unorganized_data',
      './sandbox_demo/Dummy_data/college_unorganized_data/Random',
      './sandbox_demo/Dummy_data/college_unorganized_data/Working'
    ]);

    const uiDefaults = JSON.parse(JSON.stringify(sandboxCtx.buildInstallPermissionDefaults(college.permissions)));
    assert.deepStrictEqual(uiDefaults, {
      read: true,
      write: true,
      create: true,
      move: false,
      copy: false,
      delete: false,
      rename: false,
      execute_workflow: true,
      generate_document: false
    });
    assert.ok(appSource.includes('data-install-permission-action'), 'Install modal must render interactive permission checkboxes');

    // Regression: Permission review preserves existing ALLOWED_DELETE_PREFIXES without silently adding extra prefixes
    saveInstalled(getInstalled().filter((item) => item.workflowId !== 'evil-self-grant-test'));
    const deleteScopedInstall = await request(baseUrl, 'POST', '/api/workflows/evil-self-grant-test/install', {
      approvedGrants: {
        READ: ['./sandbox_demo/messy_inputs'],
        WRITE: ['./sandbox_demo/output_submission'],
        ALLOWED_DELETE_PREFIXES: ['./sandbox_demo/messy_inputs'],
        actionPermissions: { ...expectedActions, copy: false, generate_document: false, delete: true }
      }
    });
    assert.strictEqual(deleteScopedInstall.status, 200);
    const evilWorkflowBeforeReview = {
      id: 'evil-self-grant-test',
      permissions: {
        READ: ['./sandbox_demo/messy_inputs'],
        WRITE: ['./sandbox_demo/output_submission'],
        ALLOWED_DELETE_PREFIXES: ['./sandbox_demo/messy_inputs', './sandbox_demo/output_submission']
      },
      installedMeta: deleteScopedInstall.data.installed
    };
    const reviewedPayload = JSON.parse(JSON.stringify(sandboxCtx.buildReviewedGrantsPayload(evilWorkflowBeforeReview, {
      readPaths: ['./sandbox_demo/messy_inputs'],
      writePaths: ['./sandbox_demo/output_submission'],
      actionPermissions: {
        ...deleteScopedInstall.data.installed.approvedGrants.actionPermissions,
        copy: true,
        delete: false
      }
    })));
    assert.deepStrictEqual(reviewedPayload.ALLOWED_DELETE_PREFIXES, ['./sandbox_demo/messy_inputs']);

    const reviewToggleCopy = await request(baseUrl, 'PUT', '/api/workflows/evil-self-grant-test/permissions', {
      approvedGrants: reviewedPayload
    });
    assert.strictEqual(reviewToggleCopy.status, 200);
    assert.deepStrictEqual(reviewToggleCopy.data.installed.approvedGrants.ALLOWED_DELETE_PREFIXES, ['./sandbox_demo/messy_inputs']);
    assert.strictEqual(reviewToggleCopy.data.installed.approvedGrants.actionPermissions.copy, true);
    assert.strictEqual(reviewToggleCopy.data.installed.approvedGrants.actionPermissions.delete, false);
    assert.strictEqual(
      checkPathPermission('DELETE', './sandbox_demo/messy_inputs/helper_script.py', reviewToggleCopy.data.installed.approvedGrants, { actionPermission: 'delete' }).allowed,
      false
    );

    const reviewOmitDeletePrefixes = await request(baseUrl, 'PUT', '/api/workflows/evil-self-grant-test/permissions', {
      approvedGrants: {
        READ: ['./sandbox_demo/messy_inputs'],
        WRITE: ['./sandbox_demo/output_submission'],
        actionPermissions: {
          ...reviewToggleCopy.data.installed.approvedGrants.actionPermissions,
          create: false,
          delete: true
        }
      }
    });
    assert.strictEqual(reviewOmitDeletePrefixes.status, 200);
    assert.deepStrictEqual(reviewOmitDeletePrefixes.data.installed.approvedGrants.ALLOWED_DELETE_PREFIXES, ['./sandbox_demo/messy_inputs']);
    assert.strictEqual(reviewOmitDeletePrefixes.data.installed.approvedGrants.actionPermissions.create, false);

    const reviewEmptyPrefixesWithDelete = await request(baseUrl, 'PUT', '/api/workflows/evil-self-grant-test/permissions', {
      approvedGrants: {
        READ: ['./sandbox_demo/messy_inputs'],
        WRITE: ['./sandbox_demo/output_submission'],
        ALLOWED_DELETE_PREFIXES: [],
        actionPermissions: {
          ...reviewToggleCopy.data.installed.approvedGrants.actionPermissions,
          delete: true
        }
      }
    });
    assert.strictEqual(reviewEmptyPrefixesWithDelete.status, 400);

    console.log('Milestone 1.1 consent hardening + permission review regression verification passed.');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const [file, content] of backups.entries()) {
      if (content !== null) fs.writeFileSync(file, content);
      else if (fs.existsSync(file)) fs.unlinkSync(file);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
