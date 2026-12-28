const path = require('path');
const { resolveRealPath } = require('./sandboxGuard');

const locks = new Map();

function lockKey(value) {
  const canonical = resolveRealPath(path.resolve(String(value)));
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

async function acquire(key) {
  let state = locks.get(key);
  if (!state) { state = { tail: Promise.resolve(), users: 0 }; locks.set(key, state); }
  state.users += 1;
  const previous = state.tail;
  let release;
  state.tail = new Promise((resolve) => { release = resolve; });
  await previous;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    release();
    state.users -= 1;
    if (state.users === 0) state.tail.then(() => { if (locks.get(key) === state && state.users === 0) locks.delete(key); });
  };
}

async function withPathLocks(paths, callback) {
  const keys = [...new Set((paths || []).filter(Boolean).map(lockKey))].sort();
  const releases = [];
  try {
    for (const key of keys) releases.push(await acquire(key));
    return await callback();
  } finally {
    for (let index = releases.length - 1; index >= 0; index -= 1) releases[index]();
  }
}

async function withStateLocks(orderedKeys, callback) {
  const keys = [...new Set((orderedKeys || []).filter(Boolean).map((k) => `state:${String(k)}`))];
  const releases = [];
  try {
    for (const key of keys) releases.push(await acquire(key));
    return await callback();
  } finally {
    for (let index = releases.length - 1; index >= 0; index -= 1) releases[index]();
  }
}

function activeLockCount() { return locks.size; }

module.exports = { withPathLocks, withStateLocks, activeLockCount };
