/**
 * A self-contained demo, safe to run on any Mac.
 *
 * It starts a fake web server on 127.0.0.1 that serves one 3 MB file and
 * deliberately caps every connection at 1 MB/s — which is what a lot of real
 * servers do. That cap is what makes the point: one connection moves 1 MB/s no
 * matter how fast your line is, while eight connections share the work.
 *
 * Nothing touches the internet and nothing is left on your disk afterwards.
 *
 *   npm run demo
 */

import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../bin/idlecache.js', import.meta.url));

const RATE_BYTES_PER_SECOND = 1_000_000;
const CHUNK_BYTES = Math.round(RATE_BYTES_PER_SECOND / 10);
const TICK_MS = 100;

const payload = Buffer.alloc(3 * 1024 * 1024);
for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 31 + 7) % 251;

const server = http.createServer((request, response) => {
  const range = request.headers.range;
  let body = payload;
  let status = 200;
  const headers = { 'accept-ranges': 'bytes' };

  if (range) {
    const match = /bytes=(\d+)-(\d*)/.exec(range);
    if (match) {
      const start = Number(match[1]);
      const end = match[2] ? Math.min(Number(match[2]), payload.length - 1) : payload.length - 1;
      body = payload.subarray(start, end + 1);
      status = 206;
      headers['content-range'] = `bytes ${start}-${end}/${payload.length}`;
    }
  }

  headers['content-length'] = String(body.length);
  response.writeHead(status, headers);

  // One chunk every 100 ms is the artificial per-connection speed limit.
  if (body.length <= CHUNK_BYTES) {
    response.end(body);
    return;
  }

  let offset = 0;
  const timer = setInterval(() => {
    if (offset >= body.length) {
      clearInterval(timer);
      response.end();
      return;
    }
    const slice = body.subarray(offset, offset + CHUNK_BYTES);
    offset += slice.length;
    response.write(slice);
  }, TICK_MS);

  response.on('close', () => clearInterval(timer));
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/demo-file.bin`;

const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'idlecache-demo-'));
const env = {
  ...process.env,
  IDLECACHE_DIR: path.join(workDir, 'downloads'),
  IDLECACHE_DB: path.join(workDir, 'queue.json'),
};

function runCli(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { stdio: 'inherit', env });
    child.on('close', (code) => resolve(code));
  });
}

const heading = (text) => console.log(`\n${text}`);
const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;

console.log('');
console.log('IdleCache demo');
console.log('---------------');
console.log('A fake web server is running on this Mac with a 3 MB file on it.');
console.log(`It deliberately gives each connection only 1 MB/s, like many real servers.`);
console.log('No internet is used, and everything is deleted at the end.');

heading('1) The file over ONE connection');
let started = Date.now();
await runCli(['fetch', url, '-o', path.join(workDir, 'one-connection.bin'), '-c', '1']);
const oneMs = Date.now() - started;
console.log(`   took ${seconds(oneMs)}`);

heading('2) The same file over EIGHT connections at once');
started = Date.now();
await runCli(['fetch', url, '-o', path.join(workDir, 'eight-connections.bin'), '-c', '8']);
const eightMs = Date.now() - started;
console.log(`   took ${seconds(eightMs)}`);
console.log(`   about ${(oneMs / eightMs).toFixed(1)}x faster on the same internet.`);
console.log('   That is the whole trick: more lanes, same road.');

const one = await fs.readFile(path.join(workDir, 'one-connection.bin'));
const eight = await fs.readFile(path.join(workDir, 'eight-connections.bin'));
const identical = one.equals(payload) && eight.equals(payload);
console.log(`   both files are byte-for-byte correct: ${identical ? 'yes' : 'NO'}`);

heading('3) Queue a file, then let the daemon fetch it when the link is idle');
await runCli(['queue', 'add', url]);
await runCli(['queue', 'list']);
await runCli(['daemon', '--once']);
await runCli(['queue', 'list']);

const prefetched = path.join(workDir, 'downloads', 'demo-file.bin');
const arrived = await fs.readFile(prefetched).catch(() => null);
console.log(`   saved to: ${prefetched}`);
console.log(`   matches the original: ${arrived && arrived.equals(payload) ? 'yes' : 'NO'}`);

heading('Done');
console.log('On your own files, the speed-up depends on the server: hosts that cap');
console.log('one connection at a time get much faster, hosts already giving you your');
console.log('full line speed on one stream may not change at all.');
console.log('');

server.close();
await fs.rm(workDir, { recursive: true, force: true });
