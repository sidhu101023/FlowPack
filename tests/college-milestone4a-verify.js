const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { SANDBOX_ROOT, PROJECT_ROOT } = require('../src/sandboxGuard');
const {
  executeSafeCopy,
  DEFAULT_CHUNK_BYTES,
} = require('../src/execution/safeCopyExecutor');
const {
  appendJournalRecord,
  readJournal,
  recoverIncompleteJournal,
  recoverJournalSafely,
} = require('../src/execution/copyJournal');

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeBaseGrants(readPrefix, writePrefix, overrides = {}) {
  return {
    READ: [readPrefix],
    WRITE: [writePrefix],
    CREATE: [writePrefix],
    ALLOWED_DELETE_PREFIXES: [],
    actionPermissions: {
      read: true,
      write: true,
      create: true,
      copy: true,
      generate_document: false,
      execute_workflow: true,
      move: false,
      rename: false,
      delete: false,
      ...(overrides.actionPermissions || {}),
    },
    ...(overrides.READ ? { READ: overrides.READ } : {}),
    ...(overrides.WRITE ? { WRITE: overrides.WRITE } : {}),
  };
}

function makeRequest(tmpRoot, inDir, outDir, relPath, buf, overrides = {}) {
  const srcAbs = path.join(inDir, relPath);
  const dstAbs = path.join(outDir, 'Organized', relPath);
  return {
    executionId: overrides.executionId || 'exec-m4a-1',
    approvedPlanId: overrides.approvedPlanId || 'plan-m4a-1',
    approvalFingerprint: overrides.approvalFingerprint || 'a'.repeat(64),
    operationId: overrides.operationId || 'op-1',
    sourceAbsolutePath: overrides.sourceAbsolutePath || srcAbs,
    sourceRelativePath: overrides.sourceRelativePath || relPath.replace(/\\/g, '/'),
    expectedSourceSha256: overrides.expectedSourceSha256 || sha256Buffer(buf),
    expectedSourceSize: overrides.expectedSourceSize !== undefined ? overrides.expectedSourceSize : buf.length,
    calculatedDestinationPath: overrides.calculatedDestinationPath || dstAbs,
    approvedDestinationRoot: overrides.approvedDestinationRoot || outDir,
    grants: overrides.grants || makeBaseGrants(inDir, outDir),
  };
}

async function runTests() {
  const testRoot = path.join(SANDBOX_ROOT, `_m4a_verify_${process.pid}_${crypto.randomBytes(4).toString('hex')}`);
  const inDir = path.join(testRoot, 'in');
  const outDir = path.join(testRoot, 'out');
  fs.mkdirSync(inDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  const skipped = [];
  const passed = [];
  const recordPass = (name) => {
    passed.push(name);
    console.log(`  PASS: ${name}`);
  };
  const recordSkip = (name, reason) => {
    skipped.push({ name, reason });
    console.log(`  SKIP: ${name} (${reason})`);
  };

  try {
    // 1. Successful small-file copy + hash verification after commit (17).
    {
      const data = Buffer.from('Hello FlowPack Milestone 4A safe streaming copy!\n', 'utf8');
      const srcFile = path.join(inDir, 'small.txt');
      fs.writeFileSync(srcFile, data);
      const journalPath = path.join(outDir, 'j1.jsonl');
      const req = makeRequest(testRoot, inDir, outDir, 'small.txt', data);
      const res = await executeSafeCopy(req, { journalPath });
      assert.strictEqual(res.ok, true, `Small copy failed: ${res.code} ${res.message}`);
      assert.strictEqual(res.verified, true);
      assert.strictEqual(res.state, 'committed');
      assert.strictEqual(res.destinationSha256, sha256Buffer(data));
      assert.strictEqual(res.bytesCopied, data.length);
      assert.deepStrictEqual(fs.readFileSync(req.calculatedDestinationPath), data);
      const journal = readJournal(journalPath);
      const states = journal.entries.map((e) => e.state);
      assert.deepStrictEqual(states, ['intent', 'copying', 'verified', 'committed']);
      const tempLeftovers = fs.readdirSync(path.dirname(req.calculatedDestinationPath))
        .filter((f) => f.includes('.flowpack-copy-tmp'));
      assert.strictEqual(tempLeftovers.length, 0);
      recordPass('1 & 17. Successful small-file copy + post-commit SHA-256 verification');
    }

    // 2. Successful large-file streaming copy (> 2.5 MB across multiple 64 KB chunks).
    {
      const chunkCount = 41; // 41 * 64 KB = 2.624 MB
      const largeBuf = Buffer.alloc(DEFAULT_CHUNK_BYTES * chunkCount + 123);
      for (let i = 0; i < largeBuf.length; i += 4096) {
        largeBuf[i] = (i >> 8) & 0xff;
      }
      const srcFile = path.join(inDir, 'large_binary.bin');
      fs.writeFileSync(srcFile, largeBuf);
      const journalPath = path.join(outDir, 'j2.jsonl');
      let seenChunks = 0;
      const req = makeRequest(testRoot, inDir, outDir, 'large_binary.bin', largeBuf, { operationId: 'op-large' });
      const res = await executeSafeCopy(req, {
        journalPath,
        chunkBytes: DEFAULT_CHUNK_BYTES,
        onChunk: async () => { seenChunks += 1; },
      });
      assert.strictEqual(res.ok, true, `Large copy failed: ${res.code} ${res.message}`);
      assert.ok(seenChunks > 40, `Expected >40 streamed chunks, got ${seenChunks}`);
      assert.strictEqual(res.destinationSha256, sha256Buffer(largeBuf));
      assert.strictEqual(sha256Buffer(fs.readFileSync(req.calculatedDestinationPath)), sha256Buffer(largeBuf));
      recordPass('2. Successful large-file bounded-memory streaming copy');
    }

    // 3. Source hash mismatch.
    {
      const data = Buffer.from('Actual file contents differ from expected hash', 'utf8');
      fs.writeFileSync(path.join(inDir, 'mismatch.txt'), data);
      const journalPath = path.join(outDir, 'j3.jsonl');
      const req = makeRequest(testRoot, inDir, outDir, 'mismatch.txt', data, {
        operationId: 'op-mismatch',
        expectedSourceSha256: 'f'.repeat(64),
      });
      const res = await executeSafeCopy(req, { journalPath });
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.verified, false);
      assert.strictEqual(res.code, 'SOURCE_HASH_MISMATCH');
      assert.strictEqual(fs.existsSync(req.calculatedDestinationPath), false);
      assert.strictEqual(readJournal(journalPath).latestByOperation.get('exec-m4a-1:op-mismatch').state, 'failed');
      recordPass('3. Source hash mismatch rejected without destination write');
    }

    // 4. Source mutation during copy (same size replacement mid-stream -> mtime/contents change).
    {
      const big = Buffer.alloc(140 * 1024, 'A');
      const mutated = Buffer.alloc(140 * 1024, 'B');
      const srcFile = path.join(inDir, 'mutating.bin');
      fs.writeFileSync(srcFile, big);
      const journalPath = path.join(outDir, 'j4.jsonl');
      const req = makeRequest(testRoot, inDir, outDir, 'mutating.bin', big, { operationId: 'op-mutate' });
      let didMutate = false;
      const res = await executeSafeCopy(req, {
        journalPath,
        chunkBytes: DEFAULT_CHUNK_BYTES,
        onChunk: async () => {
          if (!didMutate) {
            didMutate = true;
            // Ensure mtime shifts and content changes while keeping byte length equal.
            fs.writeFileSync(srcFile, mutated);
            const future = new Date(Date.now() + 5000);
            fs.utimesSync(srcFile, future, future);
          }
        },
      });
      assert.strictEqual(res.ok, false);
      assert.ok(
        res.code === 'SOURCE_CHANGED_DURING_COPY' || res.code === 'SOURCE_HASH_MISMATCH',
        `Unexpected code: ${res.code}`,
      );
      assert.strictEqual(fs.existsSync(req.calculatedDestinationPath), false);
      recordPass('4. Source mutation during copy detected and aborted safely');
    }

    // 5. Missing source.
    {
      const req = makeRequest(testRoot, inDir, outDir, 'does_not_exist.txt', Buffer.from('x'), {
        operationId: 'op-missing',
      });
      const res = await executeSafeCopy(req, { journalPath: path.join(outDir, 'j5.jsonl') });
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.code, 'SOURCE_NOT_FOUND');
      recordPass('5. Missing source rejected with SOURCE_NOT_FOUND');
    }

    // 6. Existing destination must NEVER be overwritten (including Windows case-insensitive match).
    {
      const srcData = Buffer.from('New incoming bytes', 'utf8');
      const existingData = Buffer.from('Original protected destination bytes', 'utf8');
      fs.writeFileSync(path.join(inDir, 'collide.txt'), srcData);
      const dstDir = path.join(outDir, 'Organized');
      fs.mkdirSync(dstDir, { recursive: true });
      fs.writeFileSync(path.join(dstDir, 'Collide.TXT'), existingData);
      const req = makeRequest(testRoot, inDir, outDir, 'collide.txt', srcData, { operationId: 'op-exist' });
      const res = await executeSafeCopy(req, { journalPath: path.join(outDir, 'j6.jsonl') });
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.code, 'DESTINATION_EXISTS');
      assert.deepStrictEqual(fs.readFileSync(path.join(dstDir, 'Collide.TXT')), existingData);
      recordPass('6. Existing destination never overwritten (case-insensitive collision caught)');
    }

    // 7. Destination created concurrently during copy (between start and pre-commit/link).
    {
      const srcData = Buffer.alloc(140 * 1024, 'Z');
      const racerData = Buffer.from('Concurrent winner stays intact', 'utf8');
      fs.writeFileSync(path.join(inDir, 'race_dest.bin'), srcData);
      const req = makeRequest(testRoot, inDir, outDir, 'race_dest.bin', srcData, { operationId: 'op-race-dst' });
      let created = false;
      const res = await executeSafeCopy(req, {
        journalPath: path.join(outDir, 'j7.jsonl'),
        chunkBytes: DEFAULT_CHUNK_BYTES,
        onChunk: async () => {
          if (!created) {
            created = true;
            fs.mkdirSync(path.dirname(req.calculatedDestinationPath), { recursive: true });
            fs.writeFileSync(req.calculatedDestinationPath, racerData);
          }
        },
      });
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.code, 'DESTINATION_EXISTS');
      assert.deepStrictEqual(fs.readFileSync(req.calculatedDestinationPath), racerData);
      recordPass('7. Destination created during copy detected with zero overwrite');
    }

    // 8. Invalid destination root (outside granted WRITE prefixes or outside sandbox).
    {
      const data = Buffer.from('Root check', 'utf8');
      fs.writeFileSync(path.join(inDir, 'rootcheck.txt'), data);
      const outsideRoot = path.join(testRoot, 'unapproved_out');
      fs.mkdirSync(outsideRoot, { recursive: true });
      const req = makeRequest(testRoot, inDir, outDir, 'rootcheck.txt', data, {
        operationId: 'op-bad-root',
        approvedDestinationRoot: outsideRoot,
        calculatedDestinationPath: path.join(outsideRoot, 'rootcheck.txt'),
      });
      const res = await executeSafeCopy(req, { journalPath: path.join(outDir, 'j8.jsonl') });
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.code, 'INVALID_DESTINATION_ROOT');
      assert.strictEqual(fs.existsSync(req.calculatedDestinationPath), false);
      recordPass('8. Invalid unapproved destination root rejected');
    }

    // 9. Path traversal attempt.
    {
      const data = Buffer.from('Traversal check', 'utf8');
      fs.writeFileSync(path.join(inDir, 'trav.txt'), data);
      const req = makeRequest(testRoot, inDir, outDir, 'trav.txt', data, {
        operationId: 'op-trav',
        calculatedDestinationPath: path.join(outDir, '..', 'outside.txt'),
      });
      const res = await executeSafeCopy(req, { journalPath: path.join(outDir, 'j9.jsonl') });
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.code, 'PATH_TRAVERSAL');
      recordPass('9. Path traversal rejected before opening files');
    }

    // 10. Reserved Windows filename rejected.
    {
      const data = Buffer.from('Reserved check', 'utf8');
      fs.writeFileSync(path.join(inDir, 'normal.txt'), data);
      const req = makeRequest(testRoot, inDir, outDir, 'normal.txt', data, {
        operationId: 'op-con',
        calculatedDestinationPath: path.join(outDir, 'Organized', 'CON.txt'),
      });
      const res = await executeSafeCopy(req, { journalPath: path.join(outDir, 'j10.jsonl') });
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.code, 'RESERVED_WINDOWS_FILENAME');
      recordPass('10. Reserved Windows filename (CON.txt) rejected');
    }

    // 11. Symlink source rejected (real OS symlink test if permitted, plus lstat enforcement test).
    {
      const realTarget = path.join(inDir, 'sym_target.txt');
      const data = Buffer.from('Symlink target payload', 'utf8');
      fs.writeFileSync(realTarget, data);
      const symPath = path.join(inDir, 'sym_link.txt');
      let realSymlinkTested = false;
      try {
        fs.symlinkSync(realTarget, symPath, 'file');
        const req = makeRequest(testRoot, inDir, outDir, 'sym_link.txt', data, { operationId: 'op-sym-src' });
        const res = await executeSafeCopy(req, { journalPath: path.join(outDir, 'j11.jsonl') });
        assert.strictEqual(res.ok, false);
        assert.strictEqual(res.code, 'SOURCE_SYMLINK_NOT_ALLOWED');
        realSymlinkTested = true;
      } catch (err) {
        if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
          // Verify symlink detection logic directly via lstat hook even when OS refuses symlink creation.
          const req = makeRequest(testRoot, inDir, outDir, 'sym_target.txt', data, { operationId: 'op-sym-src-hook' });
          const res = await executeSafeCopy(req, {
            journalPath: path.join(outDir, 'j11-hook.jsonl'),
            lstatFn: async (p) => {
              const st = await fs.promises.lstat(p);
              if (path.resolve(p) === path.resolve(realTarget)) {
                return { ...st, isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false };
              }
              return st;
            },
          });
          assert.strictEqual(res.ok, false);
          assert.strictEqual(res.code, 'SOURCE_SYMLINK_NOT_ALLOWED');
          recordSkip('11. Real OS symlink source creation', `Host privilege restriction (${err.code}); lstat rejection verified via hook`);
        } else {
          throw err;
        }
      }
      if (realSymlinkTested) {
        recordPass('11. Symlink source rejected via OS symlink');
      }
    }

    // 12. Symlink / junction destination parent rejected.
    {
      const realDestSubdir = path.join(outDir, 'RealSub');
      fs.mkdirSync(realDestSubdir, { recursive: true });
      const data = Buffer.from('Dest parent symlink payload', 'utf8');
      fs.writeFileSync(path.join(inDir, 'dstsym.txt'), data);
      const junctionPath = path.join(outDir, 'JunctionSub');
      let realJunctionTested = false;
      try {
        fs.symlinkSync(realDestSubdir, junctionPath, 'junction');
        const req = makeRequest(testRoot, inDir, outDir, 'dstsym.txt', data, {
          operationId: 'op-sym-dst',
          calculatedDestinationPath: path.join(junctionPath, 'dstsym.txt'),
        });
        const res = await executeSafeCopy(req, { journalPath: path.join(outDir, 'j12.jsonl') });
        assert.strictEqual(res.ok, false);
        assert.strictEqual(res.code, 'DESTINATION_SYMLINK_NOT_ALLOWED');
        realJunctionTested = true;
      } catch (err) {
        if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
          const req = makeRequest(testRoot, inDir, outDir, 'dstsym.txt', data, {
            operationId: 'op-sym-dst-hook',
            calculatedDestinationPath: path.join(realDestSubdir, 'dstsym.txt'),
          });
          const res = await executeSafeCopy(req, {
            journalPath: path.join(outDir, 'j12-hook.jsonl'),
            lstatFn: async (p) => {
              const st = await fs.promises.lstat(p);
              if (path.resolve(p) === path.resolve(realDestSubdir)) {
                return { ...st, isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false };
              }
              return st;
            },
          });
          assert.strictEqual(res.ok, false);
          assert.strictEqual(res.code, 'DESTINATION_SYMLINK_NOT_ALLOWED');
          recordSkip('12. Real OS junction destination parent creation', `Host privilege restriction (${err.code}); lstat rejection verified via hook`);
        } else {
          throw err;
        }
      }
      if (realJunctionTested) {
        recordPass('12. Symlink/junction destination parent rejected');
      }
    }

    // 13. Interrupted stream during read -> fails cleanly, cleans up temp, zero destination written.
    {
      const big = Buffer.alloc(140 * 1024, 'R');
      const srcFile = path.join(inDir, 'interrupted.bin');
      fs.writeFileSync(srcFile, big);
      const req = makeRequest(testRoot, inDir, outDir, 'interrupted.bin', big, { operationId: 'op-interrupt' });
      const journalPath = path.join(outDir, 'j13.jsonl');
      let reads = 0;
      const res = await executeSafeCopy(req, {
        journalPath,
        chunkBytes: DEFAULT_CHUNK_BYTES,
        openFn: async (p, flags, mode) => {
          const realHandle = await fs.promises.open(p, flags, mode);
          if (path.resolve(p) === path.resolve(srcFile)) {
            return {
              stat: () => realHandle.stat(),
              close: () => realHandle.close(),
              read: async (buf, off, len, pos) => {
                reads += 1;
                if (reads === 2) {
                  const err = new Error('Simulated mid-stream I/O interruption');
                  err.code = 'EIO';
                  throw err;
                }
                return realHandle.read(buf, off, len, pos);
              },
            };
          }
          return realHandle;
        },
      });
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.code, 'STREAM_READ_FAILED');
      assert.strictEqual(res.tempCleaned, true);
      assert.strictEqual(fs.existsSync(req.calculatedDestinationPath), false);
      recordPass('13. Interrupted stream handled with temp cleanup and zero destination');
    }

    // 14. Disk-write / flush failure (ENOSPC) -> fails cleanly with DISK_FULL and cleans up temp.
    {
      const data = Buffer.from('Disk full simulation', 'utf8');
      fs.writeFileSync(path.join(inDir, 'enospc.txt'), data);
      const req = makeRequest(testRoot, inDir, outDir, 'enospc.txt', data, { operationId: 'op-enospc' });
      const journalPath = path.join(outDir, 'j14.jsonl');
      const res = await executeSafeCopy(req, {
        journalPath,
        tempWriteOpenFn: async (p, flags, mode) => {
          const realHandle = await fs.promises.open(p, flags, mode);
          return {
            close: () => realHandle.close(),
            sync: () => realHandle.sync(),
            write: async () => {
              const err = new Error('No space left on device');
              err.code = 'ENOSPC';
              throw err;
            },
          };
        },
      });
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.code, 'DISK_FULL');
      assert.strictEqual(res.tempCleaned, true);
      assert.strictEqual(fs.existsSync(req.calculatedDestinationPath), false);
      recordPass('14. Disk-write ENOSPC failure handled cleanly with temp cleanup');
    }

    // 15. Journal persistence failure (fail at intent before copy AND fail at verified before link).
    {
      const data = Buffer.from('Journal fail test', 'utf8');
      fs.writeFileSync(path.join(inDir, 'jfail.txt'), data);
      const req1 = makeRequest(testRoot, inDir, outDir, 'jfail.txt', data, {
        operationId: 'op-jfail-intent',
        calculatedDestinationPath: path.join(outDir, 'Organized', 'jfail_1.txt'),
      });
      const resIntent = await executeSafeCopy(req1, {
        journalPath: path.join(outDir, 'j15a.jsonl'),
        journalOptions: {
          fsyncSync: () => {
            const err = new Error('Simulated fsync failure');
            err.code = 'EIO';
            throw err;
          },
        },
      });
      assert.strictEqual(resIntent.ok, false);
      assert.strictEqual(resIntent.code, 'JOURNAL_PERSISTENCE_FAILED');
      assert.strictEqual(fs.existsSync(req1.calculatedDestinationPath), false);

      // Now fail only when writing 'verified' (third journal record).
      let writeCount = 0;
      const req2 = makeRequest(testRoot, inDir, outDir, 'jfail.txt', data, {
        operationId: 'op-jfail-verified',
        calculatedDestinationPath: path.join(outDir, 'Organized', 'jfail_2.txt'),
      });
      const resVerified = await executeSafeCopy(req2, {
        journalPath: path.join(outDir, 'j15b.jsonl'),
        journalOptions: {
          writeSync: (fd, str) => {
            writeCount += 1;
            if (writeCount === 3) {
              const err = new Error('Journal write failed at verified state');
              err.code = 'ENOSPC';
              throw err;
            }
            return fs.writeSync(fd, str);
          },
        },
      });
      assert.strictEqual(resVerified.ok, false);
      assert.strictEqual(resVerified.code, 'JOURNAL_PERSISTENCE_FAILED');
      assert.strictEqual(resVerified.tempCleaned, true);
      assert.strictEqual(fs.existsSync(req2.calculatedDestinationPath), false);
      recordPass('15. Journal persistence failure aborts before temp creation and before destination commit');
    }

    // 16. Process restart with incomplete intent/copying journal records (real Node child process recovery).
    {
      const recoverJournal = path.join(outDir, 'j16-recover.jsonl');
      const orphanTemp = path.join(outDir, 'Organized', 'crash_target.txt.99999.11111111-2222-4333-8444-555555555555.flowpack-copy-tmp');
      fs.mkdirSync(path.dirname(orphanTemp), { recursive: true });
      fs.writeFileSync(orphanTemp, Buffer.from('partial uncommitted temp bytes', 'utf8'));

      const missingDest = path.join(outDir, 'Organized', 'crash_target.txt');
      const committedAfterLinkDest = path.join(outDir, 'Organized', 'already_linked_target.txt');
      const committedPayload = Buffer.from('Verified file linked just before crash', 'utf8');
      fs.writeFileSync(committedAfterLinkDest, committedPayload);

      const { appendJournalRecord } = require('../src/execution/copyJournal');
      appendJournalRecord(recoverJournal, {
        executionId: 'exec-crash-1',
        operationId: 'op-crash-copying',
        sourcePath: path.join(inDir, 'small.txt'),
        destinationPath: missingDest,
        expectedSourceSha256: sha256Buffer(committedPayload),
        expectedSourceSize: committedPayload.length,
        tempPath: orphanTemp,
        state: 'copying',
      });
      appendJournalRecord(recoverJournal, {
        executionId: 'exec-crash-1',
        operationId: 'op-crash-verified',
        sourcePath: path.join(inDir, 'small.txt'),
        destinationPath: committedAfterLinkDest,
        expectedSourceSha256: sha256Buffer(committedPayload),
        expectedSourceSize: committedPayload.length,
        tempPath: null,
        state: 'verified',
      });

      // Execute recovery in a separate Node child process to simulate fresh process restart.
      const script = `
        const { recoverIncompleteJournal, readJournal } = require(${JSON.stringify(path.resolve(__dirname, '../src/execution/copyJournal.js'))});
        const res = recoverIncompleteJournal(${JSON.stringify(recoverJournal)});
        const finalJ = readJournal(${JSON.stringify(recoverJournal)});
        console.log(JSON.stringify({ res, copying: finalJ.latestByOperation.get('exec-crash-1:op-crash-copying').state, verified: finalJ.latestByOperation.get('exec-crash-1:op-crash-verified').state }));
      `;
      const out = JSON.parse(execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' }).trim());
      assert.strictEqual(out.copying, 'recovery_required');
      assert.strictEqual(out.verified, 'committed');
      assert.strictEqual(fs.existsSync(orphanTemp), false, 'Orphaned temp file should be cleaned on restart');
      assert.strictEqual(fs.existsSync(missingDest), false);
      recordPass('16. Process restart journal recovery handles incomplete intents and orphaned temps');
    }

    // 18. No overwrite under concurrent destination creation + unsupported atomic commit + temp cleanup failure.
    {
      const data1 = Buffer.alloc(140 * 1024, '1');
      const data2 = Buffer.alloc(140 * 1024, '2');
      fs.writeFileSync(path.join(inDir, 'conc1.bin'), data1);
      fs.writeFileSync(path.join(inDir, 'conc2.bin'), data2);
      const sharedDest = path.join(outDir, 'Organized', 'shared_concurrent_dest.bin');

      const req1 = makeRequest(testRoot, inDir, outDir, 'conc1.bin', data1, {
        operationId: 'op-conc-1',
        calculatedDestinationPath: sharedDest,
      });
      const req2 = makeRequest(testRoot, inDir, outDir, 'conc2.bin', data2, {
        operationId: 'op-conc-2',
        calculatedDestinationPath: sharedDest,
      });

      const [r1, r2] = await Promise.all([
        executeSafeCopy(req1, { journalPath: path.join(outDir, 'j18a.jsonl') }),
        executeSafeCopy(req2, { journalPath: path.join(outDir, 'j18b.jsonl') }),
      ]);

      const successes = [r1, r2].filter((r) => r.ok);
      const collisions = [r1, r2].filter((r) => !r.ok && r.code === 'DESTINATION_EXISTS');
      assert.strictEqual(successes.length, 1, `Expected exactly 1 winner, got ${JSON.stringify([r1.code, r2.code])}`);
      assert.strictEqual(collisions.length, 1, `Expected exactly 1 collision, got ${JSON.stringify([r1.code, r2.code])}`);
      const winnerBuf = successes[0].operationId === 'op-conc-1' ? data1 : data2;
      assert.strictEqual(sha256Buffer(fs.readFileSync(sharedDest)), sha256Buffer(winnerBuf));

      // Unsupported atomic commit fails closed without fallback rename.
      const reqUnsup = makeRequest(testRoot, inDir, outDir, 'conc1.bin', data1, {
        operationId: 'op-unsup',
        calculatedDestinationPath: path.join(outDir, 'Organized', 'unsup_out.bin'),
      });
      const resUnsup = await executeSafeCopy(reqUnsup, {
        journalPath: path.join(outDir, 'j18-unsup.jsonl'),
        linkFn: async () => {
          const err = new Error('Operation not supported');
          err.code = 'ENOTSUP';
          throw err;
        },
      });
      assert.strictEqual(resUnsup.ok, false);
      assert.strictEqual(resUnsup.code, 'UNSUPPORTED_ATOMIC_COMMIT');
      assert.strictEqual(fs.existsSync(reqUnsup.calculatedDestinationPath), false);

      // Temp cleanup failure surfaces recovery_required.
      const reqTmpFail = makeRequest(testRoot, inDir, outDir, 'conc2.bin', data2, {
        operationId: 'op-tmp-fail',
        calculatedDestinationPath: path.join(outDir, 'Organized', 'tmp_cleanup_fail.bin'),
      });
      const resTmpFail = await executeSafeCopy(reqTmpFail, {
        journalPath: path.join(outDir, 'j18-tmpfail.jsonl'),
        unlinkFn: async () => {
          const err = new Error('Simulated unlink lock');
          err.code = 'EBUSY';
          throw err;
        },
      });
      assert.strictEqual(resTmpFail.ok, false);
      assert.strictEqual(resTmpFail.code, 'TEMP_CLEANUP_FAILED');
      assert.strictEqual(resTmpFail.state, 'recovery_required');
      assert.strictEqual(resTmpFail.tempCleanupOutstanding, true);

      recordPass('18. Concurrent no-overwrite + unsupported link fail-closed + temp cleanup error handling');
    }

    // 19. Finding 1 — Recovery rules (intent/copying never auto-commit; verified promotes cleanly; repeated idempotent).
    {
      // 19a. intent + matching zero-byte destination -> recovery_required + unexpected-destination warning.
      const jEmpty = path.join(outDir, 'j19-empty.jsonl');
      const emptyDst = path.join(outDir, 'Organized', 'empty_preexisting.txt');
      fs.writeFileSync(emptyDst, '');
      appendJournalRecord(jEmpty, {
        executionId: 'ex19', approvedPlanId: 'p19', operationId: 'op-empty-intent',
        sourcePath: path.join(inDir, 'small.txt'), destinationPath: emptyDst,
        expectedSourceSha256: sha256Buffer(Buffer.alloc(0)), expectedSourceSize: 0,
        tempPath: null, state: 'intent',
      });
      const recEmpty1 = recoverIncompleteJournal(jEmpty);
      assert.strictEqual(recEmpty1.recovered.length, 1);
      assert.strictEqual(recEmpty1.recovered[0].state, 'recovery_required');
      assert.strictEqual(recEmpty1.recovered[0].unexpectedDestinationExists, true);
      assert.ok(recEmpty1.recovered[0].warnings.some((w) => /unexpected destination/i.test(w)));

      // 19b. intent + matching non-empty destination -> recovery_required.
      const payload = Buffer.from('Unexpected pre-existing non-empty match', 'utf8');
      const nonEmptyDst = path.join(outDir, 'Organized', 'match_intent.txt');
      fs.writeFileSync(nonEmptyDst, payload);
      const jNonEmpty = path.join(outDir, 'j19-nonempty.jsonl');
      appendJournalRecord(jNonEmpty, {
        executionId: 'ex19', approvedPlanId: 'p19', operationId: 'op-match-intent',
        sourcePath: path.join(inDir, 'small.txt'), destinationPath: nonEmptyDst,
        expectedSourceSha256: sha256Buffer(payload), expectedSourceSize: payload.length,
        tempPath: null, state: 'intent',
      });
      const recNonEmpty = recoverIncompleteJournal(jNonEmpty);
      assert.strictEqual(recNonEmpty.recovered[0].state, 'recovery_required');
      assert.strictEqual(recNonEmpty.recovered[0].unexpectedDestinationExists, true);

      // 19c. copying + matching destination + orphaned owned temp -> cleans temp, refuses commit -> recovery_required.
      const copyMatchDst = path.join(outDir, 'Organized', 'match_copying.txt');
      fs.writeFileSync(copyMatchDst, payload);
      const orphanCopyTmp = `${copyMatchDst}.77777.11111111-1111-1111-1111-111111111111.flowpack-copy-tmp`;
      fs.writeFileSync(orphanCopyTmp, Buffer.from('partial'));
      const jCopying = path.join(outDir, 'j19-copying.jsonl');
      appendJournalRecord(jCopying, {
        executionId: 'ex19', approvedPlanId: 'p19', operationId: 'op-match-copying',
        sourcePath: path.join(inDir, 'small.txt'), destinationPath: copyMatchDst,
        expectedSourceSha256: sha256Buffer(payload), expectedSourceSize: payload.length,
        tempPath: orphanCopyTmp, state: 'copying',
      });
      const recCopying = recoverIncompleteJournal(jCopying);
      assert.strictEqual(fs.existsSync(orphanCopyTmp), false);
      assert.strictEqual(recCopying.recovered[0].state, 'recovery_required');
      assert.strictEqual(recCopying.recovered[0].unexpectedDestinationExists, true);

      // 19d. verified + matching dest -> committed; verified + mismatching dest -> recovery_required; repeated idempotent.
      const jVer = path.join(outDir, 'j19-verified.jsonl');
      const verMatchDst = path.join(outDir, 'Organized', 'ver_match.txt');
      const verMismatchDst = path.join(outDir, 'Organized', 'ver_mismatch.txt');
      fs.writeFileSync(verMatchDst, payload);
      fs.writeFileSync(verMismatchDst, Buffer.from('WRONG CONTENT'));
      appendJournalRecord(jVer, {
        executionId: 'ex19', approvedPlanId: 'p19', operationId: 'op-ver-match',
        sourcePath: path.join(inDir, 'small.txt'), destinationPath: verMatchDst,
        expectedSourceSha256: sha256Buffer(payload), expectedSourceSize: payload.length,
        tempPath: null, state: 'verified',
      });
      appendJournalRecord(jVer, {
        executionId: 'ex19', approvedPlanId: 'p19', operationId: 'op-ver-mismatch',
        sourcePath: path.join(inDir, 'small.txt'), destinationPath: verMismatchDst,
        expectedSourceSha256: sha256Buffer(payload), expectedSourceSize: payload.length,
        tempPath: null, state: 'verified',
      });
      const recVer1 = recoverIncompleteJournal(jVer);
      assert.strictEqual(recVer1.recovered.find((r) => r.operationId === 'op-ver-match').state, 'committed');
      assert.strictEqual(recVer1.recovered.find((r) => r.operationId === 'op-ver-mismatch').state, 'recovery_required');
      const entriesBeforeRepeat = readJournal(jVer).entries.length;
      const recVer2 = recoverIncompleteJournal(jVer);
      assert.strictEqual(recVer2.recovered.length, 0);
      assert.strictEqual(readJournal(jVer).entries.length, entriesBeforeRepeat);

      recordPass('19. Finding 1 recovery rules & idempotency verified');
    }

    // 20. Finding 2 — Strict explicit copy permission checks (no legacy fallback).
    {
      const data = Buffer.from('Permission matrix payload', 'utf8');
      fs.writeFileSync(path.join(inDir, 'perm_check.txt'), data);

      // Missing actionPermissions altogether (legacy-style grants).
      const rMissing = await executeSafeCopy(makeRequest(testRoot, inDir, outDir, 'perm_check.txt', data, {
        operationId: 'op-perm-missing',
        calculatedDestinationPath: path.join(outDir, 'Organized', 'perm_1.txt'),
        grants: { READ: [inDir], WRITE: [outDir], CREATE: [outDir], ALLOWED_DELETE_PREFIXES: [] },
      }));
      assert.strictEqual(rMissing.ok, false);
      assert.strictEqual(rMissing.code, 'COPY_PERMISSION_DENIED');

      // Empty actionPermissions {}.
      const rEmpty = await executeSafeCopy(makeRequest(testRoot, inDir, outDir, 'perm_check.txt', data, {
        operationId: 'op-perm-empty',
        calculatedDestinationPath: path.join(outDir, 'Organized', 'perm_2.txt'),
        grants: { READ: [inDir], WRITE: [outDir], CREATE: [outDir], actionPermissions: {} },
      }));
      assert.strictEqual(rEmpty.ok, false);
      assert.strictEqual(rEmpty.code, 'COPY_PERMISSION_DENIED');

      // copy: false.
      const rFalse = await executeSafeCopy(makeRequest(testRoot, inDir, outDir, 'perm_check.txt', data, {
        operationId: 'op-perm-false',
        calculatedDestinationPath: path.join(outDir, 'Organized', 'perm_3.txt'),
        grants: makeBaseGrants(inDir, outDir, { actionPermissions: { copy: false } }),
      }));
      assert.strictEqual(rFalse.ok, false);
      assert.strictEqual(rFalse.code, 'COPY_PERMISSION_DENIED');

      // Unrelated permissions (read, write, create, move=true) without copy.
      const gNoCopy = makeBaseGrants(inDir, outDir);
      delete gNoCopy.actionPermissions.copy;
      gNoCopy.actionPermissions.move = true;
      const rUnrel = await executeSafeCopy(makeRequest(testRoot, inDir, outDir, 'perm_check.txt', data, {
        operationId: 'op-perm-unrelated',
        calculatedDestinationPath: path.join(outDir, 'Organized', 'perm_4.txt'),
        grants: gNoCopy,
      }));
      assert.strictEqual(rUnrel.ok, false);
      assert.strictEqual(rUnrel.code, 'COPY_PERMISSION_DENIED');

      // copy: true -> succeeds.
      const rAllowed = await executeSafeCopy(makeRequest(testRoot, inDir, outDir, 'perm_check.txt', data, {
        operationId: 'op-perm-true',
        calculatedDestinationPath: path.join(outDir, 'Organized', 'perm_ok.txt'),
        grants: makeBaseGrants(inDir, outDir, { actionPermissions: { copy: true } }),
      }), { journalPath: path.join(outDir, 'j20.jsonl') });
      assert.strictEqual(rAllowed.ok, true);

      recordPass('20. Finding 2 strict explicit copy permission enforcement verified');
    }

    // 21. Finding 3 — Concurrent parent directory creation (Promise.all) + EEXIST symlink race guard.
    {
      const p1 = Buffer.from('Parallel file A content', 'utf8');
      const p2 = Buffer.from('Parallel file B content', 'utf8');
      fs.writeFileSync(path.join(inDir, 'parA.txt'), p1);
      fs.writeFileSync(path.join(inDir, 'parB.txt'), p2);
      const sharedNewDir = path.join(outDir, 'FreshParallelCategory', 'Nested');
      assert.strictEqual(fs.existsSync(sharedNewDir), false);

      const reqA = makeRequest(testRoot, inDir, outDir, 'parA.txt', p1, {
        operationId: 'op-par-a',
        calculatedDestinationPath: path.join(sharedNewDir, 'parA.txt'),
      });
      const reqB = makeRequest(testRoot, inDir, outDir, 'parB.txt', p2, {
        operationId: 'op-par-b',
        calculatedDestinationPath: path.join(sharedNewDir, 'parB.txt'),
      });
      const sharedJournal = path.join(outDir, 'j21-shared.jsonl');
      const [resA, resB] = await Promise.all([
        executeSafeCopy(reqA, { journalPath: sharedJournal }),
        executeSafeCopy(reqB, { journalPath: sharedJournal }),
      ]);
      assert.strictEqual(resA.ok, true, `Parallel A failed: ${resA.code} ${resA.message}`);
      assert.strictEqual(resB.ok, true, `Parallel B failed: ${resB.code} ${resB.message}`);
      assert.deepStrictEqual(fs.readFileSync(reqA.calculatedDestinationPath), p1);
      assert.deepStrictEqual(fs.readFileSync(reqB.calculatedDestinationPath), p2);

      // Competing junction/symlink swapped right when mkdir sees EEXIST must be rejected!
      const raceTarget = path.join(outDir, 'CompetingJunctionTarget');
      fs.mkdirSync(raceTarget, { recursive: true });
      const raceParent = path.join(outDir, 'CompetingJunctionParent');
      const reqRace = makeRequest(testRoot, inDir, outDir, 'parA.txt', p1, {
        operationId: 'op-par-junction-race',
        calculatedDestinationPath: path.join(raceParent, 'parA.txt'),
      });
      const resRace = await executeSafeCopy(reqRace, {
        journalPath: path.join(outDir, 'j21-race.jsonl'),
        mkdirFn: async (dirPath) => {
          if (path.resolve(dirPath) === path.resolve(raceParent)) {
            fs.symlinkSync(raceTarget, raceParent, 'junction');
            const err = new Error('Simulated concurrent junction EEXIST');
            err.code = 'EEXIST';
            throw err;
          }
          return fs.promises.mkdir(dirPath);
        },
      });
      assert.strictEqual(resRace.ok, false);
      assert.strictEqual(resRace.code, 'DESTINATION_SYMLINK_NOT_ALLOWED');
      assert.strictEqual(fs.existsSync(path.join(raceTarget, 'parA.txt')), false);

      recordPass('21. Finding 3 concurrent mkdir EEXIST + competing junction rejection verified');
    }

    // 22. Finding 4 — Missing failure journal records & dual-fault recovery_required reporting.
    {
      // 22a. Case-insensitive pre-commit collision records 'failed' in journal.
      const big = Buffer.alloc(140 * 1024, 'C');
      fs.writeFileSync(path.join(inDir, 'ci_race.bin'), big);
      const dstCi = path.join(outDir, 'Organized', 'CiRaceTarget.bin');
      const jCi = path.join(outDir, 'j22-ci.jsonl');
      let spawnedSibling = false;
      const rCi = await executeSafeCopy(makeRequest(testRoot, inDir, outDir, 'ci_race.bin', big, {
        operationId: 'op-f4-ci',
        calculatedDestinationPath: dstCi,
      }), {
        journalPath: jCi,
        onChunk: async () => {
          if (!spawnedSibling) {
            spawnedSibling = true;
            fs.writeFileSync(path.join(outDir, 'Organized', 'ciracetarget.bin'), Buffer.from('case sibling'));
          }
        },
      });
      assert.strictEqual(rCi.ok, false);
      assert.strictEqual(rCi.code, 'DESTINATION_EXISTS');
      assert.strictEqual(rCi.journalRecorded, true);
      assert.strictEqual(readJournal(jCi).latestByOperation.get('exec-m4a-1:op-f4-ci').state, 'failed');

      // 22b. Temp verification failure records 'failed' in journal.
      const data = Buffer.from('Temp verify error payload', 'utf8');
      fs.writeFileSync(path.join(inDir, 'tmpver_err.txt'), data);
      const jTmpErr = path.join(outDir, 'j22-tmperr.jsonl');
      let openCount = 0;
      const rTmpErr = await executeSafeCopy(makeRequest(testRoot, inDir, outDir, 'tmpver_err.txt', data, {
        operationId: 'op-f4-tmperr',
        calculatedDestinationPath: path.join(outDir, 'Organized', 'tmpver_err_out.txt'),
      }), {
        journalPath: jTmpErr,
        openFn: async (p, flags, mode) => {
          openCount += 1;
          if (p.includes('.flowpack-copy-tmp') && openCount >= 2) {
            const err = new Error('Simulated temp verification read failure');
            err.code = 'EIO';
            throw err;
          }
          return fs.promises.open(p, flags, mode);
        },
      });
      assert.strictEqual(rTmpErr.ok, false);
      assert.strictEqual(rTmpErr.journalRecorded, true);
      assert.strictEqual(readJournal(jTmpErr).latestByOperation.get('exec-m4a-1:op-f4-tmperr').state, 'failed');

      // 22c. Dual-fault: primary failure AND failure-journal persistence failure -> recovery_required preserving both errors.
      const jDual = path.join(outDir, 'j22-dual.jsonl');
      let jWrites = 0;
      const rDual = await executeSafeCopy(makeRequest(testRoot, inDir, outDir, 'tmpver_err.txt', data, {
        operationId: 'op-f4-dual',
        expectedSourceSha256: 'e'.repeat(64),
        calculatedDestinationPath: path.join(outDir, 'Organized', 'dual_out.txt'),
      }), {
        journalPath: jDual,
        journalOptions: {
          writeSync: (fd, str) => {
            jWrites += 1;
            if (jWrites === 3) {
              const err = new Error('Simulated journal ENOSPC while writing failed record');
              err.code = 'ENOSPC';
              throw err;
            }
            return fs.writeSync(fd, str);
          },
        },
      });
      assert.strictEqual(rDual.ok, false);
      assert.strictEqual(rDual.code, 'SOURCE_HASH_MISMATCH');
      assert.strictEqual(rDual.state, 'recovery_required');
      assert.strictEqual(rDual.journalFailure, true);
      assert.strictEqual(rDual.journalErrorCode, 'JOURNAL_PERSISTENCE_FAILED');

      recordPass('22. Finding 4 failure journal recording & dual-fault preservation verified');
    }

    // 23. Finding 5 — Journal directory creation error, shared-journal locking, live recovery exclusion, malformed/truncated JSONL, and all state failures.
    {
      // 23a. mkdirSync inside try/catch -> JOURNAL_PERSISTENCE_FAILED when parent path is blocked by file.
      const blockerFile = path.join(outDir, 'not_a_journal_dir');
      fs.writeFileSync(blockerFile, 'blocker');
      let mkdirErrCaught = null;
      try {
        appendJournalRecord(path.join(blockerFile, 'sub', 'j.jsonl'), { operationId: 'op-mkdir', state: 'intent' });
      } catch (e) {
        mkdirErrCaught = e;
      }
      assert.ok(mkdirErrCaught && mkdirErrCaught.code === 'JOURNAL_PERSISTENCE_FAILED');

      // 23b. Concurrent recovery during active streaming copy never deletes active temp file.
      const activeBuf = Buffer.alloc(140 * 1024, 'L');
      fs.writeFileSync(path.join(inDir, 'live_rec.bin'), activeBuf);
      const sharedJ = path.join(outDir, 'j23-live.jsonl');
      let recoveryResultDuringCopy = null;
      let tempExistedDuringRecovery = false;
      const liveCopyRes = await executeSafeCopy(makeRequest(testRoot, inDir, outDir, 'live_rec.bin', activeBuf, {
        operationId: 'op-live-rec',
        calculatedDestinationPath: path.join(outDir, 'Organized', 'live_rec_out.bin'),
      }), {
        journalPath: sharedJ,
        chunkBytes: DEFAULT_CHUNK_BYTES,
        onChunk: async ({ tempPath }) => {
          if (!recoveryResultDuringCopy) {
            recoveryResultDuringCopy = await recoverJournalSafely(sharedJ);
            tempExistedDuringRecovery = fs.existsSync(tempPath);
          }
        },
      });
      assert.strictEqual(liveCopyRes.ok, true);
      assert.strictEqual(tempExistedDuringRecovery, true, 'Active temp file must NOT be removed by concurrent recovery');
      assert.strictEqual(recoveryResultDuringCopy.skippedActive.length, 1);
      assert.strictEqual(recoveryResultDuringCopy.recovered.length, 0);

      // 23c. Malformed JSONL line -> fails closed in both recoverIncompleteJournal & executeSafeCopy.
      const jMalformed = path.join(outDir, 'j23-malformed.jsonl');
      fs.writeFileSync(jMalformed, '{"operationId":"op1","state":"intent"}\n{broken_json\n', 'utf8');
      const recBad = recoverIncompleteJournal(jMalformed);
      assert.strictEqual(recBad.ok, false);
      assert.strictEqual(recBad.code, 'JOURNAL_CORRUPTED');
      assert.strictEqual(recBad.requiresManualRecovery, true);
      assert.deepStrictEqual(recBad.invalidLines, [2]);

      const dSmall = Buffer.from('corrupt check', 'utf8');
      fs.writeFileSync(path.join(inDir, 'jcorrupt.txt'), dSmall);
      const rCorrupt = await executeSafeCopy(makeRequest(testRoot, inDir, outDir, 'jcorrupt.txt', dSmall, {
        operationId: 'op-jcorrupt',
        calculatedDestinationPath: path.join(outDir, 'Organized', 'jcorrupt_out.txt'),
      }), { journalPath: jMalformed });
      assert.strictEqual(rCorrupt.ok, false);
      assert.strictEqual(rCorrupt.code, 'JOURNAL_CORRUPTED');
      assert.strictEqual(rCorrupt.state, 'recovery_required');

      // 23d. Truncated final JSONL line (valid JSON or partial JSON without trailing newline).
      const jTrunc = path.join(outDir, 'j23-trunc.jsonl');
      fs.writeFileSync(jTrunc, '{"operationId":"op1","state":"intent"}', 'utf8'); // missing \n
      const recTrunc = recoverIncompleteJournal(jTrunc);
      assert.strictEqual(recTrunc.ok, false);
      assert.strictEqual(recTrunc.code, 'JOURNAL_CORRUPTED');
      assert.strictEqual(recTrunc.invalidLineDetails[0].truncated, true);

      // 23e. Journal failure at copying (2nd write) and committed (4th write).
      for (const failAtWrite of [2, 4]) {
        const fname = `jfail_step_${failAtWrite}.txt`;
        fs.writeFileSync(path.join(inDir, fname), dSmall);
        let count = 0;
        const stepRes = await executeSafeCopy(makeRequest(testRoot, inDir, outDir, fname, dSmall, {
          operationId: `op-jfail-${failAtWrite}`,
          calculatedDestinationPath: path.join(outDir, 'Organized', `out_${fname}`),
        }), {
          journalPath: path.join(outDir, `j23-fail-${failAtWrite}.jsonl`),
          journalOptions: {
            writeSync: (fd, str) => {
              count += 1;
              if (count === failAtWrite) {
                const err = new Error(`Simulated journal fail at step ${failAtWrite}`);
                err.code = 'EIO';
                throw err;
              }
              return fs.writeSync(fd, str);
            },
          },
        });
        assert.strictEqual(stepRes.ok, false);
        assert.strictEqual(stepRes.code, 'JOURNAL_PERSISTENCE_FAILED');
        assert.strictEqual(stepRes.state, 'recovery_required');
      }

      recordPass('23. Finding 5 journal locking, live-copy isolation, and corruption fail-closed verified');
    }

    // 24. Finding 6 — Invalid approvalFingerprint and invalid/protected journalPath rejected before disk mutation.
    {
      const data = Buffer.from('Validation check payload', 'utf8');
      fs.writeFileSync(path.join(inDir, 'val_chk.txt'), data);

      const rBadFp = await executeSafeCopy(makeRequest(testRoot, inDir, outDir, 'val_chk.txt', data, {
        operationId: 'op-bad-fp',
        approvalFingerprint: 'short-invalid-fp',
      }));
      assert.strictEqual(rBadFp.ok, false);
      assert.strictEqual(rBadFp.code, 'INVALID_REQUEST');

      const rProtectedJournal = await executeSafeCopy(makeRequest(testRoot, inDir, outDir, 'val_chk.txt', data, {
        operationId: 'op-prot-j',
        calculatedDestinationPath: path.join(outDir, 'Organized', 'val_out1.txt'),
      }), {
        journalPath: path.join(PROJECT_ROOT, 'server.js'),
      });
      assert.strictEqual(rProtectedJournal.ok, false);
      assert.strictEqual(rProtectedJournal.code, 'PROTECTED_RESOURCE');

      const rEnvJournal = await executeSafeCopy(makeRequest(testRoot, inDir, outDir, 'val_chk.txt', data, {
        operationId: 'op-env-j',
        calculatedDestinationPath: path.join(outDir, 'Organized', 'val_out1b.txt'),
      }), {
        journalPath: path.join(outDir, '.env.production'),
      });
      assert.strictEqual(rEnvJournal.ok, false);
      assert.strictEqual(rEnvJournal.code, 'PROTECTED_RESOURCE');

      const rTravJournal = await executeSafeCopy(makeRequest(testRoot, inDir, outDir, 'val_chk.txt', data, {
        operationId: 'op-trav-j',
        calculatedDestinationPath: path.join(outDir, 'Organized', 'val_out2.txt'),
      }), {
        journalPath: path.join(outDir, '..', 'escaped_journal.jsonl'),
      });
      assert.strictEqual(rTravJournal.ok, false);
      assert.strictEqual(rTravJournal.code, 'INVALID_JOURNAL_PATH');

      const rOutsideJournal = await executeSafeCopy(makeRequest(testRoot, inDir, outDir, 'val_chk.txt', data, {
        operationId: 'op-out-j',
        calculatedDestinationPath: path.join(outDir, 'Organized', 'val_out3.txt'),
      }), {
        journalPath: path.join(inDir, 'ungranted_dir', 'j.jsonl'),
      });
      assert.strictEqual(rOutsideJournal.ok, false);
      assert.strictEqual(rOutsideJournal.code, 'INVALID_JOURNAL_PATH');

      // Existing directory used as journalPath rejected cleanly.
      const dirAsJournal = path.join(outDir, 'DirNotFile');
      fs.mkdirSync(dirAsJournal, { recursive: true });
      const rDirJournal = await executeSafeCopy(makeRequest(testRoot, inDir, outDir, 'val_chk.txt', data, {
        operationId: 'op-dir-j',
        calculatedDestinationPath: path.join(outDir, 'Organized', 'val_out4.txt'),
      }), {
        journalPath: dirAsJournal,
      });
      assert.strictEqual(rDirJournal.ok, false);
      assert.strictEqual(rDirJournal.code, 'INVALID_JOURNAL_PATH');

      recordPass('24. Finding 6 approvalFingerprint and journalPath validation verified');
    }

    // 25. Finding 7 — TEMP_CLEANUP_FAILED recovery resolution + ambiguous temp preservation.
    {
      const data = Buffer.from('Recovery cleanup resolution payload', 'utf8');
      fs.writeFileSync(path.join(inDir, 'rec_cleanup.txt'), data);
      const jCleanup = path.join(outDir, 'j25-cleanup.jsonl');
      const dstCleanup = path.join(outDir, 'Organized', 'rec_cleanup_out.txt');
      const resFail = await executeSafeCopy(makeRequest(testRoot, inDir, outDir, 'rec_cleanup.txt', data, {
        operationId: 'op-f7-cleanup',
        calculatedDestinationPath: dstCleanup,
      }), {
        journalPath: jCleanup,
        unlinkFn: async () => {
          const err = new Error('Transient AV lock');
          err.code = 'EBUSY';
          throw err;
        },
      });
      assert.strictEqual(resFail.ok, false);
      assert.strictEqual(resFail.code, 'TEMP_CLEANUP_FAILED');
      assert.strictEqual(resFail.state, 'recovery_required');
      assert.strictEqual(resFail.destinationVerified, true);
      assert.strictEqual(fs.existsSync(resFail.tempPath), true);

      // Recovery while lock still holds must stay idempotent without deleting destination or duplicating rows.
      const countBeforeBusyRec = readJournal(jCleanup).entries.length;
      const recStillBusy = recoverIncompleteJournal(jCleanup, {
        unlinkSync: () => { const e = new Error('Still locked'); e.code = 'EBUSY'; throw e; },
      });
      assert.strictEqual(recStillBusy.recovered.length, 0);
      assert.strictEqual(readJournal(jCleanup).entries.length, countBeforeBusyRec);

      // Once lock releases, recovery cleans the owned temp file, re-verifies dest, and resolves to committed!
      const recResolved = recoverIncompleteJournal(jCleanup);
      assert.strictEqual(recResolved.recovered.length, 1);
      assert.strictEqual(recResolved.recovered[0].state, 'committed');
      assert.strictEqual(recResolved.recovered[0].tempRemoved, true);
      assert.strictEqual(fs.existsSync(resFail.tempPath), false);
      assert.deepStrictEqual(fs.readFileSync(dstCleanup), data);

      // Ambiguous file NOT matching *.flowpack-copy-tmp in dest dir must never be deleted on recovery!
      const jAmbig = path.join(outDir, 'j25-ambig.jsonl');
      const userImportantFile = path.join(outDir, 'Organized', 'user_important_note.txt');
      fs.writeFileSync(userImportantFile, 'Do not delete!');
      appendJournalRecord(jAmbig, {
        executionId: 'ex25', approvedPlanId: 'p25', operationId: 'op-ambig',
        sourcePath: path.join(inDir, 'rec_cleanup.txt'),
        destinationPath: path.join(outDir, 'Organized', 'missing_dst.txt'),
        expectedSourceSha256: sha256Buffer(data), expectedSourceSize: data.length,
        tempPath: userImportantFile,
        state: 'copying',
      });
      const recAmbig = recoverIncompleteJournal(jAmbig);
      assert.strictEqual(fs.existsSync(userImportantFile), true, 'Ambiguous file must be preserved for manual review');
      assert.strictEqual(recAmbig.recovered[0].ambiguousTempPreserved, true);
      assert.strictEqual(recAmbig.recovered[0].state, 'recovery_required');

      recordPass('25. Finding 7 TEMP_CLEANUP_FAILED recovery & ambiguous file preservation verified');
    }

    // Verify recovery journal itself passes directly too.
    assert.strictEqual(typeof recoverIncompleteJournal, 'function');

    console.log(`\nMilestone 4A Verification Summary: ${passed.length} passed, ${skipped.length} skipped (0 failures).`);
  } finally {
    fs.rmSync(testRoot, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('Milestone 4A verification failed:', err);
  process.exit(1);
});
