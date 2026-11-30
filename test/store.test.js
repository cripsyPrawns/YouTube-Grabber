import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { Queue } from '../src/store.js';

async function tempFile() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'idlecache-queue-'));
  return { dir, file: path.join(dir, 'queue.json') };
}

test('jobs survive a reopen and keep their order', async () => {
  const { dir, file } = await tempFile();
  try {
    const queue = await Queue.open(file);
    await queue.add('https://example.com/a.bin', '/tmp');
    await queue.add('https://example.com/b.bin', '/tmp');

    const reopened = await Queue.open(file);
    assert.equal(reopened.list().length, 2);
    assert.equal(reopened.nextPending().url, 'https://example.com/a.bin');

    await reopened.setStatus(1, 'done', { bytes: 1234 });
    assert.equal(reopened.nextPending().url, 'https://example.com/b.bin');
    assert.deepEqual(reopened.counts(), { pending: 1, done: 1 });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('reset requeues failed jobs and clears their progress', async () => {
  const { dir, file } = await tempFile();
  try {
    const queue = await Queue.open(file);
    const job = await queue.add('https://example.com/a.bin', '/tmp');
    await queue.setStatus(job.id, 'failed', { error: 'boom', bytes: 900 });

    assert.equal(await queue.reset(), 1);
    const [updated] = queue.list();
    assert.equal(updated.status, 'pending');
    assert.equal(updated.error, null);
    assert.equal(updated.bytes, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('clearFinished drops only done and failed jobs', async () => {
  const { dir, file } = await tempFile();
  try {
    const queue = await Queue.open(file);
    const first = await queue.add('https://example.com/a.bin', '/tmp');
    const second = await queue.add('https://example.com/b.bin', '/tmp');
    await queue.add('https://example.com/c.bin', '/tmp');
    await queue.setStatus(first.id, 'done');
    await queue.setStatus(second.id, 'failed', { error: 'boom' });

    assert.equal(await queue.clearFinished(), 2);
    assert.deepEqual(
      queue.list().map((job) => job.status),
      ['pending'],
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
