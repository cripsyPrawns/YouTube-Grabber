import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { fetchFile, guessFilename, splitRanges } from '../src/downloader.js';

function serve(payload, supportsRanges) {
  const seen = [];
  const server = http.createServer((request, response) => {
    const header = request.headers.range || null;
    seen.push(header);

    let body = payload;
    let status = 200;
    const headers = { 'accept-ranges': supportsRanges ? 'bytes' : 'none' };

    if (header && supportsRanges) {
      const match = /bytes=(\d+)-(\d*)/.exec(header);
      assert.ok(match, `unexpected range header ${header}`);
      const start = Number(match[1]);
      const end = match[2] ? Math.min(Number(match[2]), payload.length - 1) : payload.length - 1;
      body = payload.subarray(start, end + 1);
      status = 206;
      headers['content-range'] = `bytes ${start}-${end}/${payload.length}`;
    }

    headers['content-length'] = String(body.length);
    response.writeHead(status, headers);
    response.end(body);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, seen, port: server.address().port });
    });
  });
}

async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'idlecache-'));
}

test('splitRanges covers every byte exactly once', () => {
  for (const [total, parts] of [
    [1000, 4],
    [999, 7],
    [3, 8],
    [1, 1],
    [262144, 8],
    [7, 3],
  ]) {
    const ranges = splitRanges(total, parts);
    const covered = ranges.reduce((sum, range) => sum + (range.end - range.start + 1), 0);
    assert.equal(covered, total, `${total}/${parts} -> ${JSON.stringify(ranges)}`);
  }
});

test('splitRanges produces contiguous, ordered, inclusive ranges', () => {
  const ranges = splitRanges(1000, 4);
  assert.equal(ranges[0].start, 0);
  assert.equal(ranges.at(-1).end, 999);
  for (let i = 1; i < ranges.length; i += 1) {
    assert.equal(ranges[i].start, ranges[i - 1].end + 1);
  }
});

test('splitRanges never makes more parts than there are bytes', () => {
  assert.equal(splitRanges(2, 8).length, 2);
  assert.deepEqual(splitRanges(0, 8), []);
  assert.deepEqual(splitRanges(500, 1), [{ start: 0, end: 499 }]);
});

test('guessFilename prefers Content-Disposition, falls back to the URL', () => {
  const headers = new Headers({ 'content-disposition': 'attachment; filename="movie.mp4"' });
  assert.equal(guessFilename('https://example.com/get?id=1', headers), 'movie.mp4');
  assert.equal(
    guessFilename('https://example.com/videos/Big%20File.mp4?sig=abc', new Headers()),
    'Big File.mp4',
  );
});

test('parallel ranges reassemble the file byte for byte', async () => {
  const payload = Buffer.alloc(4 * 1024 * 1024);
  for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251;

  const { server, seen, port } = await serve(payload, true);
  const dir = await tempDir();
  try {
    const dest = path.join(dir, 'out.bin');
    await fetchFile(`http://127.0.0.1:${port}/out.bin`, {
      dest,
      parts: 8,
      showProgress: false,
    });

    assert.deepEqual(await fs.readFile(dest), payload);
    const ranged = seen.filter((header) => header && header !== 'bytes=0-0');
    assert.equal(ranged.length, 8, `requests seen: ${JSON.stringify(seen)}`);
    assert.deepEqual(await fs.readdir(dir), ['out.bin']);
  } finally {
    server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a server without range support still downloads correctly', async () => {
  const payload = Buffer.alloc(512 * 1024, 7);
  const { server, port } = await serve(payload, false);
  const dir = await tempDir();
  try {
    const dest = path.join(dir, 'out.bin');
    await fetchFile(`http://127.0.0.1:${port}/out.bin`, { dest, parts: 8, showProgress: false });
    assert.deepEqual(await fs.readFile(dest), payload);
    assert.deepEqual(await fs.readdir(dir), ['out.bin']);
  } finally {
    server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a torn download resumes instead of starting over', async () => {
  const payload = Buffer.alloc(2 * 1024 * 1024);
  for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 7) % 253;

  const { server, seen, port } = await serve(payload, true);
  const dir = await tempDir();
  try {
    const dest = path.join(dir, 'out.bin');
    // Pretend an earlier run already wrote the first 100_000 bytes of part 0.
    await fs.writeFile(`${dest}.part0`, payload.subarray(0, 100_000));

    await fetchFile(`http://127.0.0.1:${port}/out.bin`, { dest, parts: 8, showProgress: false });

    assert.deepEqual(await fs.readFile(dest), payload);
    // Part 0 must have asked only for the remainder, not the whole range again.
    assert.ok(
      seen.includes(`bytes=100000-${Math.floor(payload.length / 8) - 1}`),
      `requests seen: ${JSON.stringify(seen)}`,
    );
  } finally {
    server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
