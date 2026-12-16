import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ManagedWork } from '../managed-work.js';

test('tracked initialization includes chained asynchronous work before disposal', async () => {
  const work = new ManagedWork(1000);
  try {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const events = [];
    const running = work.run(async () => {
      await gate;
      await new Promise(resolve => setTimeout(resolve, 5));
      events.push('ready');
    });
    let finished = false;
    const settling = work.settle().then(() => { finished = true; });
    await Promise.resolve();
    assert.equal(finished, false);
    release();
    await Promise.all([running, settling]);
    assert.deepEqual(events, ['ready']);
    assert.equal(work.pending.size, 0);
  } finally { work.close(); }
});

test('unsettled plugin work reports timeout and releases tracking on close', async () => {
  const work = new ManagedWork(10);
  work.run(() => new Promise(() => {}));
  try {
    assert.equal(work.pending.size, 1);
    await assert.rejects(work.settle(), /未结束，无法确认彻底清理/);
  } finally { work.close(); work.close(); }
  assert.equal(work.pending.size, 0);
});

test('host bookkeeping outside the managed owner cannot delay cleanup', async () => {
  const work = new ManagedWork(10);
  try {
    work.run(() => work.outside(() => new Promise(() => {})));
    assert.equal(work.pending.size, 0);
    await work.settle();
  } finally { work.close(); }
});
