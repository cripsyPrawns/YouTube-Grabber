#!/usr/bin/env node
/**
 * YouTube Grabber — a small local web app.
 *
 *   npm run yt            then open the printed http://127.0.0.1:7878
 *   npm run yt -- --port 8080 --dir ~/Movies
 *
 * Node's own http server, no dependencies. Every download is a yt-dlp process,
 * so the whole thing is: a page, a probe endpoint and a job queue.
 *
 * Runs the same on macOS, Windows and Linux; everything OS-specific lives in
 * lib/platform.js.
 */
import { createReadStream } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { openUrl, revealInFileManager, revealLabel } from '../lib/platform.js';
import { PUBLIC_DIR, resolveTools } from './lib/tools.js';
import { JobManager } from './lib/jobs.js';
import { cleanError, probe, runYtDlp } from './lib/ytdlp.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** Where the support link is remembered when it is set from the page rather than a flag. */
const CONFIG_FILE = path.resolve(process.env.YTGRAB_CONFIG || path.join(HERE, 'config.json'));

const argv = process.argv.slice(2);
const flagValue = (name, fallback) => {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};

async function readConfig() {
  try {
    return JSON.parse(await readFile(CONFIG_FILE, 'utf8'));
  } catch {
    return {};
  }
}

const savedConfig = await readConfig();

const START_PORT = Number(flagValue('--port', process.env.PORT || 7878));
const OUTPUT_DIR = path.resolve(
  flagValue('--dir', process.env.YTDL_DIR || path.join(os.homedir(), 'Downloads', 'YouTube')),
);
const OPEN_BROWSER = !argv.includes('--no-open');
let supportUrl = flagValue('--support', process.env.SUPPORT_URL || savedConfig.supportUrl || 'https://www.buymeacoffee.com/');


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
  '.woff2': 'font/woff2',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.opus': 'audio/ogg',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.wav': 'audio/wav',
  '.aac': 'audio/aac',
};

const tools = await resolveTools();
let ytdlpVersion = '';
let jsRuntime = false;
/** Why yt-dlp would not even print its version, when it will not run at all. */
let ytdlpBroken = '';
if (tools.ytdlp) {
  try {
    const { stdout, code, stderr } = await runYtDlp(tools.ytdlp, ['--version']);
    if (code === 0) {
      ytdlpVersion = stdout.trim().split('\n').pop() || '';
    } else {
      ytdlpBroken = cleanError(stderr) || 'yt-dlp did not run';
    }
  } catch (error) {
    ytdlpBroken = error.message;
  }
  if (!ytdlpBroken) {
    try {
      // --js-runtimes only exists in recent yt-dlp; probe for it rather than assume.
      const probeRuntime = await runYtDlp(tools.ytdlp, [
        '--js-runtimes',
        `node:${process.execPath}`,
        '--version',
      ]);
      jsRuntime = probeRuntime.code === 0;
    } catch {
      jsRuntime = false;
    }
  }
}

await mkdir(OUTPUT_DIR, { recursive: true });
const jobs = new JobManager({ tools, outDir: OUTPUT_DIR, jsRuntime });

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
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

/** Accept a full URL, a /watch link, or a bare 11-character video id. */
function normalizeUrl(input) {
  const raw = String(input || '').trim();
  if (!raw) throw new Error('Paste a video link first');
  if (/^(https?:\/\/|www\.)/i.test(raw)) return raw.replace(/^www\./i, 'https://www.');
  if (/^[\w-]{11}$/.test(raw)) return `https://www.youtube.com/watch?v=${raw}`;
  throw new Error('That does not look like a video link');
}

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

function safeFileName(name) {
  const base = path.basename(String(name || ''));
  if (!base || base !== name || base.includes('..')) return null;
  if (base.endsWith('.part') || base.endsWith('.ytdl')) return null;
  return path.join(OUTPUT_DIR, base);
}

async function serveJobFile(response, job, query) {
  const file = safeFileName(query.get('name'));
  if (!file) {
    sendJson(response, 400, { error: 'Bad file name' });
    return;
  }
  let info;
  try {
    info = await stat(file);
  } catch {
    sendJson(response, 404, { error: 'That file is no longer on disk' });
    return;
  }
  const inline = query.get('inline') === '1';
  const name = path.basename(file);
  const disposition = `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`;
  response.writeHead(200, {
    'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'content-length': info.size,
    'content-disposition': disposition,
  });
  createReadStream(file).pipe(response);
}

async function proxyThumbnail(response, target) {
  let url;
  try {
    url = new URL(target);
  } catch {
    sendJson(response, 400, { error: 'Bad thumbnail URL' });
    return;
  }
  if (!/^https?:$/.test(url.protocol)) {
    sendJson(response, 400, { error: 'Bad thumbnail URL' });
    return;
  }
  try {
    const upstream = await fetch(url, { headers: { accept: 'image/*' } });
    if (!upstream.ok || !upstream.body) {
      sendJson(response, 502, { error: `Thumbnail host said ${upstream.status}` });
      return;
    }
    response.writeHead(200, {
      'content-type': upstream.headers.get('content-type') || 'image/jpeg',
      'cache-control': 'public, max-age=3600',
    });
    Readable.fromWeb(upstream.body).pipe(response);
  } catch (error) {
    sendJson(response, 502, { error: error.message });
  }
}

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
      ok: tools.ok && !ytdlpBroken,
      missing: tools.missing,
      broken: ytdlpBroken || null,
      ytdlp: tools.ytdlp ? { path: tools.ytdlp, version: ytdlpVersion } : null,
      ffmpeg: tools.ffmpeg ? { path: tools.ffmpeg } : null,
      outDir: OUTPUT_DIR,
      platform: process.platform,
      revealLabel: revealLabel(),
      supportUrl,
    });
    return;
  }

  // POST /api/support — remember where the tip jar points (the page's own setting).
  if (parts[1] === 'support' && request.method === 'POST') {
    try {
      const body = await readJson(request);
      const next = String(body.url || '').trim();
      if (!/^https?:\/\/\S+$/i.test(next)) {
        sendJson(response, 400, { error: 'That does not look like a web address' });
        return;
      }
      supportUrl = next;
      await writeFile(CONFIG_FILE, `${JSON.stringify({ supportUrl, savedAt: new Date().toISOString() }, null, 2)}\n`);
      sendJson(response, 200, { supportUrl });
    } catch (error) {
      sendJson(response, 400, { error: error.message });
    }
    return;
  }

  // POST /api/info
  if (parts[1] === 'info' && request.method === 'POST') {
    if (!tools.ytdlp) {
      sendJson(response, 503, { error: 'yt-dlp is missing — run `node youtube/setup.js`' });
      return;
    }
    if (ytdlpBroken) {
      sendJson(response, 503, { error: ytdlpBroken });
      return;
    }
    try {
      const body = await readJson(request);
      const info = await probe(tools.ytdlp, normalizeUrl(body.url), { jsRuntime });
      sendJson(response, 200, info);
    } catch (error) {
      sendJson(response, 400, { error: error.message });
    }
    return;
  }

  // GET /api/thumb?u=<encoded>
  if (parts[1] === 'thumb' && request.method === 'GET') {
    await proxyThumbnail(response, url.searchParams.get('u') || '');
    return;
  }

  if (parts[1] === 'jobs') {
    const id = parts[2];
    const action = parts[3];

    if (!id) {
      if (request.method === 'GET') {
        sendJson(response, 200, { jobs: jobs.list(), outDir: OUTPUT_DIR });
        return;
      }
      if (request.method === 'POST') {
        if (!tools.ok) {
          sendJson(response, 503, { error: 'yt-dlp and ffmpeg are required — run `node youtube/setup.js`' });
          return;
        }
        try {
          const body = await readJson(request);
          const job = jobs.add({ ...body, url: normalizeUrl(body.url) });
          sendJson(response, 201, job);
        } catch (error) {
          sendJson(response, 400, { error: error.message });
        }
        return;
      }
    }

    if (id && !jobs.has(id)) {
      sendJson(response, 404, { error: 'Unknown download' });
      return;
    }

    if (id && !action) {
      if (request.method === 'GET') {
        sendJson(response, 200, jobs.get(id));
        return;
      }
      if (request.method === 'DELETE') {
        sendJson(response, 200, { ok: jobs.remove(id) });
        return;
      }
    }

    if (id && action === 'cancel' && request.method === 'POST') {
      sendJson(response, 200, jobs.cancel(id));
      return;
    }

    if (id && action === 'reveal' && request.method === 'POST') {
      const job = jobs.get(id);
      const file = job?.files?.find((entry) => entry.kind === 'video')
        || job?.files?.[0];
      if (!file) {
        sendJson(response, 400, { error: 'Nothing saved yet' });
        return;
      }
      try {
        revealInFileManager(path.join(OUTPUT_DIR, file.name));
        sendJson(response, 200, { ok: true });
      } catch (error) {
        sendJson(response, 500, { error: error.message });
      }
      return;
    }

    if (id && action === 'file' && request.method === 'GET') {
      await serveJobFile(response, jobs.get(id), url.searchParams);
      return;
    }
  }

  sendJson(response, 404, { error: 'Not found' });
}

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
  `\n  YouTube Grabber\n` +
    `  ${home}\n\n` +
    `  saving to   ${OUTPUT_DIR}\n` +
    `  yt-dlp      ${tools.ytdlp || 'missing'} ${ytdlpVersion}\n` +
    `  ffmpeg      ${tools.ffmpeg || 'missing'}\n\n`,
);
if (!tools.ok) {
  process.stdout.write(`  Missing tools: ${tools.missing.join(', ')}\n  Run: node youtube/setup.js\n\n`);
}
process.stdout.write('  Ctrl-C to stop\n\n');

if (OPEN_BROWSER) openUrl(home);

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close();
    process.exit(0);
  });
}
