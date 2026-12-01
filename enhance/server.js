#!/usr/bin/env node
/**
 * Lumen Enhance — a local video enhancer with a subscription paywall.
 *
 *   npm run enhance                then open the printed http://127.0.0.1:7979
 *   npm run enhance -- --port 8080 --dir ~/Movies
 *
 * Node's own http server, no dependencies. Every render is one ffmpeg process,
 * so the whole thing is: a page, an upload, and a render queue.
 */
import { spawn } from 'node:child_process';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { openUrl, revealInFileManager } from '../lib/platform.js';
import { Accounts, PLANS, planOf } from './lib/accounts.js';
import { EnhanceManager } from './lib/jobs.js';
import { parseProbe } from './lib/pipeline.js';
import {
  DATA_DIR,
  LIBRARY_FILE,
  MEDIA_DIR,
  PUBLIC_DIR,
  resolveTools,
} from './lib/tools.js';

const argv = process.argv.slice(2);
const flagValue = (name, fallback) => {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};

const START_PORT = Number(flagValue('--port', process.env.PORT || 7979));
const OUTPUT_DIR = path.resolve(flagValue('--dir', MEDIA_DIR));
const OPEN_BROWSER = !argv.includes('--no-open');
const MAX_UPLOAD_BYTES = Number(flagValue('--max-upload', String(8 * 1024 ** 3)));
const ADMIN_KEY = process.env.ENHANCE_ADMIN_KEY || '';
const STRIPE_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.m4v': 'video/mp4',
};

const tools = await resolveTools();
await mkdir(OUTPUT_DIR, { recursive: true });
await mkdir(DATA_DIR, { recursive: true });

let ffmpegVersion = '';
if (tools.ffmpeg) {
  // `ffmpeg -version` writes to stdout; `-i` writes to stderr. Read both.
  const { stdout, stderr } = await runFfmpeg(['-hide_banner', '-version']);
  ffmpegVersion = /ffmpeg version (\S+)/.exec(`${stdout}\n${stderr}`)?.[1] || '';
}

const accounts = await Accounts.open();
const library = await loadLibrary();
const jobs = new EnhanceManager({
  tools,
  mediaDir: OUTPUT_DIR,
  jobsFile: path.join(DATA_DIR, 'jobs.json'),
  onSettled: refundJob,
});
await jobs.load();

/** A render that did not finish must not cost the customer their minutes. */
async function refundJob(job) {
  if (!job || !job.owner || !job.minutes || job.refunded || job.status === 'done') return;
  job.refunded = true;
  const account = accounts.userById(job.owner);
  if (account) await accounts.refund(account, job.minutes).catch(() => {});
}

// ---------- small helpers ----------

function sendJson(response, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...headers,
  });
  response.end(body);
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1_000_000) throw new Error('Request body is too large');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text ? JSON.parse(text) : {};
}

function tokenOf(request) {
  const header = request.headers.authorization || '';
  if (header.startsWith('Bearer ')) return header.slice(7).trim();
  const match = /(?:^|;\s*)sid=([a-f0-9]{16,})/.exec(request.headers.cookie || '');
  return match ? match[1] : '';
}

function requireUser(request, response) {
  const user = accounts.userForToken(tokenOf(request));
  if (!user) {
    sendJson(response, 401, { error: 'Sign in first' });
    return null;
  }
  return user;
}

function sessionCookie(token) {
  return `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 86_400}`;
}

/** ffmpeg prints what it knows on stderr; there is no ffprobe here. */
function runFfmpeg(args, { timeout = 20_000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!tools.ffmpeg) {
      reject(new Error('ffmpeg is missing — run `node youtube/setup.js`'));
      return;
    }
    const child = spawn(tools.ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-20_000); });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

async function writeJsonFile(file, value) {
  const temp = path.join(DATA_DIR, `.${path.basename(file)}.${process.pid}.tmp`);
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`);
  await rename(temp, file);
}

async function loadLibrary() {
  try {
    const raw = JSON.parse(await readFile(LIBRARY_FILE, 'utf8'));
    return Array.isArray(raw) ? raw.filter((entry) => entry?.file && entry?.id) : [];
  } catch {
    return [];
  }
}

const saveLibrary = () => writeJsonFile(LIBRARY_FILE, library.slice(-40));

// ---------- static + media ----------

async function serveStatic(response, pathname) {
  const relative = pathname === '/' || pathname === '/index.html' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.join(PUBLIC_DIR, relative);
  if (!file.startsWith(PUBLIC_DIR + path.sep) && relative !== 'index.html') {
    sendJson(response, 403, { error: 'Forbidden' });
    return;
  }
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error('not a file');
    response.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'content-length': info.size,
      'cache-control': 'no-cache',
    });
    createReadStream(file).pipe(response);
  } catch {
    sendJson(response, 404, { error: 'Not found' });
  }
}

/**
 * Video with HTTP range support. Without 206 responses Safari refuses to play
 * at all, and Chrome will not let you scrub — which is fatal for a before/after
 * player whose whole point is jumping around.
 */
async function serveMedia(request, response, name, { download = false } = {}) {
  if (!/^[\w.-]+\.(mp4|mov|webm|mkv|m4v)$/i.test(name)) {
    sendJson(response, 400, { error: 'Bad media name' });
    return;
  }
  const file = path.join(OUTPUT_DIR, name);
  let info;
  try {
    info = await stat(file);
    if (!info.isFile()) throw new Error('not a file');
  } catch {
    sendJson(response, 404, { error: 'That video is no longer on disk' });
    return;
  }

  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  // `?download=1` hands the file over as a file. It is the only way to give it
  // to the user when the server cannot open their Finder (a sandbox, a session
  // with no desktop), so it has to work rather than be a nicety.
  const disposition = download
    ? `attachment; filename*=UTF-8''${encodeURIComponent(name)}`
    : null;
  const dispositionHeaders = disposition ? { 'content-disposition': disposition } : {};
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range || '');

  if (!range) {
    response.writeHead(200, {
      'content-type': type,
      'content-length': info.size,
      'accept-ranges': 'bytes',
      'cache-control': 'no-cache',
      ...dispositionHeaders,
    });
    if (request.method === 'HEAD') response.end();
    else createReadStream(file).pipe(response);
    return;
  }

  let start = range[1] === '' ? null : Number(range[1]);
  let end = range[2] === '' ? null : Number(range[2]);
  if (start === null && end === null) {
    sendJson(response, 400, { error: 'Bad range' });
    return;
  }
  if (start === null) {
    // "bytes=-500" means the last 500 bytes.
    start = Math.max(0, info.size - end);
    end = info.size - 1;
  } else if (end === null || end >= info.size) {
    end = info.size - 1;
  }
  if (start > end || start >= info.size) {
    response.writeHead(416, { 'content-range': `bytes */${info.size}` });
    response.end();
    return;
  }

  response.writeHead(206, {
    'content-type': type,
    'content-length': end - start + 1,
    'content-range': `bytes ${start}-${end}/${info.size}`,
    'accept-ranges': 'bytes',
    'cache-control': 'no-cache',
    ...dispositionHeaders,
  });
  if (request.method === 'HEAD') {
    response.end();
    return;
  }
  const stream = createReadStream(file, { start, end });
  stream.on('error', () => response.end());
  stream.pipe(response);
}

// ---------- uploads ----------

async function receiveUpload(request, response, url) {
  const rawName = String(url.searchParams.get('name') || 'video.mp4');
  const base = path.basename(rawName).replace(/[^\w.\- ]+/g, '_').slice(-80);
  const ext = (path.extname(base) || '.mp4').toLowerCase();
  if (!MIME[ext] || !MIME[ext].startsWith('video/')) {
    sendJson(response, 415, { error: `Cannot read ${ext} files — use .mp4, .mov, .webm or .mkv` });
    return;
  }
  const declared = Number(request.headers['content-length'] || 0);
  if (declared > MAX_UPLOAD_BYTES) {
    sendJson(response, 413, { error: `That file is larger than ${(MAX_UPLOAD_BYTES / 1024 ** 3).toFixed(0)} GB` });
    return;
  }

  const id = randomUUID();
  const file = `${id}${ext}`;
  const target = path.join(OUTPUT_DIR, file);
  const out = createWriteStream(target);
  let streamError = null;
  out.on('error', (error) => {
    streamError = error;
  });
  let bytes = 0;

  try {
    for await (const chunk of request) {
      bytes += chunk.length;
      if (bytes > MAX_UPLOAD_BYTES) throw new Error('That file is too large');
      if (!out.write(chunk)) await new Promise((resolve) => out.once('drain', resolve));
      if (streamError) throw streamError;
    }
    await new Promise((resolve, reject) => {
      out.end((error) => (error ? reject(error) : resolve()));
    });
    if (streamError) throw streamError;
  } catch (error) {
    out.destroy();
    await unlink(target).catch(() => {});
    sendJson(response, 400, { error: error.message });
    return;
  }

  const source = { id, name: base, file, bytes, info: null, createdAt: Date.now() };
  const info = await probeSource(target);
  if (!info) {
    await unlink(target).catch(() => {});
    sendJson(response, 415, { error: 'That file has no video track ffmpeg can read' });
    return;
  }
  source.info = info;
  library.push(source);
  await saveLibrary();
  sendJson(response, 201, { source: publicSource(source) });
}

async function probeSource(file) {
  const { stderr } = await runFfmpeg(['-hide_banner', '-i', file]);
  return parseProbe(stderr);
}

function publicSource(source) {
  return {
    id: source.id,
    name: source.name,
    bytes: source.bytes,
    info: source.info,
    url: `/api/media/${source.file}`,
  };
}

/** A generated clip, so the app can be tried before you upload anything. */
async function makeSample() {
  // One sample per installation; a second click reuses it instead of leaving
  // another copy in the library.
  const existing = library.find((entry) => entry.sample);
  if (existing) {
    try {
      await stat(path.join(OUTPUT_DIR, existing.file));
      return existing;
    } catch {
      library.splice(library.indexOf(existing), 1);
    }
  }
  const id = randomUUID();
  const file = `${id}.mp4`;
  const target = path.join(OUTPUT_DIR, file);
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=480x270:rate=24:duration=8',
    '-f', 'lavfi', '-i', 'sine=frequency=420:sample_rate=48000:duration=8',
    '-c:v', 'libx264', '-crf', '30', '-preset', 'veryfast',
    '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k',
    '-shortest', '-movflags', '+faststart', target,
  ];
  const { code, stderr } = await runFfmpeg(args, { timeout: 60_000 });
  if (code !== 0) throw new Error(stderr.split('\n').pop() || 'Could not build the sample clip');
  const info = await probeSource(target);
  if (!info) throw new Error('Could not read the sample clip back');
  const source = { id, name: 'sample-clip.mp4', file, bytes: 0, info, createdAt: Date.now(), sample: true };
  source.bytes = (await stat(target)).size;
  library.push(source);
  await saveLibrary();
  return source;
}

// ---------- stripe ----------

/** Stripe's scheme: HMAC-SHA256 over "<timestamp>.<raw body>". */
function verifyStripe(secret, header, body) {
  const parts = {};
  for (const piece of String(header || '').split(',')) {
    const [key, value] = piece.split('=');
    if (!key || !value) continue;
    (parts[key] ||= []).push(value);
  }
  const timestamp = parts.t?.[0];
  const signatures = parts.v1 || [];
  if (!timestamp || !signatures.length) return false;
  const expected = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return signatures.some(
    (signature) =>
      signature.length === expected.length &&
      timingSafeEqual(Buffer.from(signature), Buffer.from(expected)),
  );
}

async function readRaw(request, limit = 1_000_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error('Request body is too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// ---------- routing ----------

async function handle(request, response) {
  const url = new URL(request.url, 'http://127.0.0.1');
  const parts = url.pathname.split('/').filter(Boolean);

  if (parts[0] !== 'api') {
    await serveStatic(response, url.pathname);
    return;
  }

  // GET /api/health
  if (parts[1] === 'health' && request.method === 'GET') {
    sendJson(response, 200, {
      ok: tools.ok,
      missing: tools.missing,
      ffmpeg: tools.ffmpeg ? { path: tools.ffmpeg, version: ffmpegVersion } : null,
      mediaDir: OUTPUT_DIR,
      plans: Object.values(PLANS),
    });
    return;
  }

  // GET /api/plans
  if (parts[1] === 'plans' && request.method === 'GET') {
    sendJson(response, 200, { plans: Object.values(PLANS) });
    return;
  }

  // GET /api/me
  if (parts[1] === 'me' && request.method === 'GET') {
    const user = accounts.userForToken(tokenOf(request));
    sendJson(response, 200, { user: accounts.publicUser(user) });
    return;
  }

  // POST /api/auth/{signup,login,demo,logout}
  if (parts[1] === 'auth' && request.method === 'POST') {
    const action = parts[2];
    try {
      if (action === 'logout') {
        await accounts.logout(tokenOf(request));
        sendJson(response, 200, { user: null }, { 'set-cookie': 'sid=; Path=/; Max-Age=0' });
        return;
      }
      let token;
      let user;
      if (action === 'demo') {
        ({ token, user } = await accounts.login('demo@enhance.local', 'demo1234'));
      } else if (action === 'signup') {
        const body = await readJson(request);
        ({ token, user } = await accounts.signup(body.email, body.password));
      } else if (action === 'login') {
        const body = await readJson(request);
        ({ token, user } = await accounts.login(body.email, body.password));
      } else {
        sendJson(response, 404, { error: 'Not found' });
        return;
      }
      await accounts.expireStale();
      sendJson(response, 200, { user: accounts.publicUser(user) }, { 'set-cookie': sessionCookie(token) });
    } catch (error) {
      sendJson(response, 400, { error: error.message });
    }
    return;
  }

  // POST /api/licence  { key } — redeem a subscription key
  if (parts[1] === 'licence' && request.method === 'POST') {
    const user = requireUser(request, response);
    if (!user) return;
    try {
      const body = await readJson(request);
      await accounts.activate(user, body.key);
      sendJson(response, 200, { user: accounts.publicUser(user) });
    } catch (error) {
      sendJson(response, 400, { error: error.message });
    }
    return;
  }

  // POST /api/admin/licence — mint a key (needs ENHANCE_ADMIN_KEY)
  if (parts[1] === 'admin' && parts[2] === 'licence' && request.method === 'POST') {
    if (!ADMIN_KEY) {
      sendJson(response, 503, {
        error: 'Set ENHANCE_ADMIN_KEY before starting the server, or run `node enhance/mint.js`',
      });
      return;
    }
    if (request.headers['x-admin-key'] !== ADMIN_KEY) {
      sendJson(response, 401, { error: 'Wrong admin key' });
      return;
    }
    try {
      const body = await readJson(request);
      const key = accounts.mintLicense(body.plan, body.days);
      sendJson(response, 201, { key, licence: accounts.readLicense(key) });
    } catch (error) {
      sendJson(response, 400, { error: error.message });
    }
    return;
  }

  // POST /api/webhook/stripe — payment went through, hand out a licence
  if (parts[1] === 'webhook' && parts[2] === 'stripe' && request.method === 'POST') {
    const body = await readRaw(request, 2_000_000);
    if (STRIPE_SECRET && !verifyStripe(STRIPE_SECRET, request.headers['stripe-signature'], body)) {
      sendJson(response, 400, { error: 'Bad signature' });
      return;
    }
    try {
      const event = JSON.parse(body);
      if (event.type === 'checkout.session.completed') {
        const session = event.data?.object || {};
        const email = String(session.customer_details?.email || session.customer_email || '').toLowerCase();
        const user = accounts.userByEmail(email);
        if (user) {
          const plan = session.metadata?.plan || 'pro';
          await accounts.activate(user, accounts.mintLicense(plan, 31));
        }
      }
      sendJson(response, 200, { received: true });
    } catch (error) {
      sendJson(response, 400, { error: error.message });
    }
    return;
  }

  // ---------- sources ----------

  if (parts[1] === 'sources') {
    if (!parts[2] && request.method === 'GET') {
      sendJson(response, 200, { sources: library.map(publicSource) });
      return;
    }
    if (parts[2] === 'upload' && request.method === 'POST') {
      await receiveUpload(request, response, url);
      return;
    }
    if (parts[2] === 'sample' && request.method === 'POST') {
      try {
        const source = await makeSample();
        sendJson(response, 201, { source: publicSource(source) });
      } catch (error) {
        sendJson(response, 500, { error: error.message });
      }
      return;
    }
    if (parts[2] && parts[3] === 'media' && request.method === 'GET') {
      const source = library.find((entry) => entry.id === parts[2]);
      if (!source) {
        sendJson(response, 404, { error: 'Unknown source' });
        return;
      }
      await serveMedia(request, response, source.file, {
        download: url.searchParams.get('download') === '1',
      });
      return;
    }
  }

  // GET /api/media/<file>[?download=1]
  if (parts[1] === 'media' && (request.method === 'GET' || request.method === 'HEAD')) {
    await serveMedia(request, response, parts[2] || '', {
      download: url.searchParams.get('download') === '1',
    });
    return;
  }

  // ---------- jobs ----------

  if (parts[1] === 'jobs') {
    const id = parts[2];
    const action = parts[3];

    if (!id) {
      if (request.method === 'GET') {
        sendJson(response, 200, { jobs: jobs.list() });
        return;
      }
      if (request.method === 'POST') {
        const user = requireUser(request, response);
        if (!user) return;
        if (!tools.ok) {
          sendJson(response, 503, { error: 'ffmpeg is required — run `node youtube/setup.js`' });
          return;
        }
        let charged = 0;
        try {
          const body = await readJson(request);
          const source = library.find((entry) => entry.id === body.sourceId);
          if (!source) throw new Error('Pick a video first');

          const plan = planOf(user);
          const limit = Math.round(Number(body.settings?.limitSeconds) || 0);
          const seconds = Math.min(limit > 0 ? limit : Infinity, source.info?.duration || 0);
          const minutes = Math.max(0.1, Math.round((seconds / 60) * 10) / 10);

          if (minutes > accounts.remainingMinutes(user)) {
            throw new Error(
              `That render needs ${minutes.toFixed(1)} min but the ${plan.name} plan has ${accounts.remainingMinutes(user).toFixed(1)} min left this month`,
            );
          }
          await accounts.charge(user, minutes);
          charged = minutes;

          const job = jobs.add({
            source,
            settings: body.settings,
            plan,
            owner: user.id,
            minutes,
          });
          sendJson(response, 201, { job, user: accounts.publicUser(user) });
        } catch (error) {
          if (charged) await accounts.refund(user, charged).catch(() => {});
          sendJson(response, 400, { error: error.message });
        }
        return;
      }
    }

    if (id && !jobs.has(id)) {
      sendJson(response, 404, { error: 'Unknown render' });
      return;
    }

    if (id && !action && request.method === 'GET') {
      sendJson(response, 200, jobs.get(id));
      return;
    }

    if (id && !action && request.method === 'DELETE') {
      sendJson(response, 200, { ok: jobs.remove(id) });
      return;
    }

    if (id && action === 'cancel' && request.method === 'POST') {
      const result = jobs.cancel(id);
      await refundJob(jobs.raw(id));
      sendJson(response, 200, result);
      return;
    }

    if (id && action === 'reveal' && request.method === 'POST') {
      const job = jobs.raw(id);
      if (!job?.output) {
        sendJson(response, 400, { error: 'Nothing rendered yet' });
        return;
      }
      const file = path.join(OUTPUT_DIR, job.output);
      // A sandboxed or headless server cannot open Finder; say so and give the
      // page what it needs to hand the file over itself.
      const revealed = await revealInFileManager(file);
      sendJson(response, 200, {
        ok: revealed,
        file,
        downloadUrl: `/api/media/${job.output}?download=1`,
      });
      return;
    }
  }

  sendJson(response, 404, { error: 'Not found' });
}

// ---------- boot ----------

const server = http.createServer((request, response) => {
  handle(request, response).catch((error) => {
    if (!response.headersSent) sendJson(response, 500, { error: error.message });
    else response.end();
  });
});

async function listen(port, attempts = 20) {
  for (let offset = 0; offset < attempts; offset += 1) {
    const candidate = port + offset;
    const bound = await new Promise((resolve) => {
      const onError = (error) => {
        server.off('listening', onListening);
        resolve(error.code === 'EADDRINUSE' ? null : error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve(true);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(candidate, '127.0.0.1');
    });
    if (bound === true) return candidate;
    if (bound) throw bound;
  }
  throw new Error(`No free port between ${port} and ${port + attempts - 1}`);
}

const port = await listen(START_PORT);
const home = `http://127.0.0.1:${port}`;

process.stdout.write(
  `\n  Lumen Enhance\n` +
    `  ${home}\n\n` +
    `  renders to  ${OUTPUT_DIR}\n` +
    `  ffmpeg      ${tools.ffmpeg || 'missing'} ${ffmpegVersion}\n` +
    `  demo login  demo@enhance.local / demo1234\n\n`,
);
if (!tools.ok) {
  process.stdout.write(`  Missing tools: ${tools.missing.join(', ')}\n  Run: node youtube/setup.js\n\n`);
}
if (!ADMIN_KEY) {
  process.stdout.write('  Licence keys: set ENHANCE_ADMIN_KEY to mint them from the API.\n\n');
}
process.stdout.write('  Ctrl-C to stop\n\n');

if (OPEN_BROWSER) openUrl(home);

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close();
    process.exit(0);
  });
}
