/**
 * Parallel, resumable downloading.
 *
 * The one thing a link cannot do is store unused capacity: bytes you did not
 * move yesterday are gone. Two things are possible instead.
 *
 *   1. Move the bytes you want over many connections at once. A single HTTP
 *      stream is held back by the server's per-connection throttle and by TCP
 *      window growth; N ranged requests usually beat one stream badly.
 *   2. Move bytes you will want *later* while the link is quiet, so they are
 *      already on disk when you ask for them. That is the daemon's job.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { once } from 'node:events';

export const USER_AGENT = 'idlecache/0.1';
export const DEFAULT_MIN_CHUNK = 256 * 1024;
const STATE_SUFFIX = '.idlecache.json';

export class DownloadError extends Error {}

export function humanBytes(input) {
  let value = Number(input) || 0;
  for (const unit of ['B', 'KB', 'MB', 'GB']) {
    if (Math.abs(value) < 1024) {
      return unit === 'B' ? `${value.toFixed(0)} B` : `${value.toFixed(1)} ${unit}`;
    }
    value /= 1024;
  }
  return `${value.toFixed(1)} TB`;
}

/** Split [0, total) into at most `parts` contiguous inclusive ranges. */
export function splitRanges(total, parts) {
  if (!Number.isFinite(total) || total <= 0) return [];
  const count = Math.max(1, Math.min(Math.trunc(parts) || 1, total));
  const size = Math.floor(total / count);
  const extra = total % count;
  const ranges = [];
  let start = 0;
  for (let i = 0; i < count; i += 1) {
    const length = size + (i < extra ? 1 : 0);
    if (length <= 0) continue;
    ranges.push({ start, end: start + length - 1 });
    start += length;
  }
  return ranges;
}

function decode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Pick a filename from Content-Disposition, else from the URL path. */
export function guessFilename(url, headers, fallback = 'download.bin') {
  const disposition = (headers && headers.get && headers.get('content-disposition')) || '';
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
  if (encoded) {
    const name = path.basename(decode(encoded[1].trim().replace(/^"|"$/g, '')));
    if (name) return name;
  }
  const plain = /filename="?([^";]+)"?/i.exec(disposition);
  if (plain) {
    const name = path.basename(plain[1].trim());
    if (name) return name;
  }
  try {
    const name = path.basename(decode(new URL(url).pathname));
    if (name) return name;
  } catch {
    /* not a URL we can parse */
  }
  return fallback;
}

/**
 * Ask the server for one byte to learn the size and whether ranges work.
 * Returns { url, total, ranges, status, headers }.
 */
export async function probe(url, options = {}) {
  const timeout = options.timeout ?? 0;
  const response = await fetch(url, {
    headers: { 'user-agent': USER_AGENT, range: 'bytes=0-0', 'accept-encoding': 'identity' },
    redirect: 'follow',
    signal: timeout > 0 ? AbortSignal.timeout(timeout) : undefined,
  });

  const headers = response.headers;

  if (response.status === 206) {
    const contentRange = headers.get('content-range') || '';
    const tail = contentRange.includes('/') ? contentRange.split('/').pop().trim() : '';
    const total = /^\d+$/.test(tail) ? Number(tail) : 0;
    if (response.body) await response.body.cancel().catch(() => {});
    return { url, total, ranges: total > 0, status: 206, headers };
  }

  if (!response.ok) {
    if (response.body) await response.body.cancel().catch(() => {});
    throw new DownloadError(`HTTP ${response.status} ${response.statusText} for ${url}`);
  }

  const length = Number(headers.get('content-length') || 0) || 0;
  const accepts = /bytes/i.test(headers.get('accept-ranges') || '');
  if (response.body) await response.body.cancel().catch(() => {});
  return { url, total: length, ranges: accepts && length > 0, status: response.status, headers };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function sizeOf(file) {
  try {
    return (await fsp.stat(file)).size;
  } catch {
    return 0;
  }
}

class Progress {
  constructor(total, stream, quiet) {
    this.total = total;
    this.done = 0;
    this.stream = stream;
    this.quiet = quiet;
    this.tty = Boolean(stream.isTTY);
    this.started = Date.now();
    this.lastRender = 0;
  }

  add(bytes) {
    this.done += bytes;
    if (this.quiet) return;
    const now = Date.now();
    if (now - this.lastRender >= 200 || (this.total && this.done >= this.total)) {
      this.lastRender = now;
      this.render();
    }
  }

  render() {
    const elapsed = Math.max((Date.now() - this.started) / 1000, 1e-6);
    const rate = this.done / elapsed;
    let line;
    if (this.total) {
      const fraction = Math.min(this.done / this.total, 1);
      const filled = Math.round(fraction * 28);
      const bar = '#'.repeat(filled) + '-'.repeat(28 - filled);
      line = `[${bar}] ${(fraction * 100).toFixed(1).padStart(5)}%  ${humanBytes(
        this.done,
      )}/${humanBytes(this.total)}  ${humanBytes(rate)}/s`;
    } else {
      line = `${humanBytes(this.done)}  ${humanBytes(rate)}/s`;
    }
    this.stream.write(this.tty ? `\r${line}   ` : `${line}\n`);
  }

  finish() {
    if (this.quiet) return;
    this.render();
    if (this.tty) this.stream.write('\n');
  }
}

/** Resume one byte range into `file`, appending to whatever is already there. */
async function fetchRange(url, start, end, file, progress, options = {}) {
  const span = end - start + 1;
  const timeout = options.timeout ?? 0;
  const retries = options.retries ?? 3;

  for (let attempt = 0; ; attempt += 1) {
    const have = await sizeOf(file);
    if (have >= span) return;

    try {
      const response = await fetch(url, {
        headers: {
          'user-agent': USER_AGENT,
          range: `bytes=${start + have}-${end}`,
          'accept-encoding': 'identity',
        },
        redirect: 'follow',
        signal: timeout > 0 ? AbortSignal.timeout(timeout) : undefined,
      });

      if (response.status !== 206 && response.status !== 200) {
        throw new DownloadError(`HTTP ${response.status} for bytes ${start + have}-${end}`);
      }

      const sink = fs.createWriteStream(file, { flags: 'a' });
      let received = 0;
      try {
        for await (const chunk of response.body) {
          if (!sink.write(chunk)) await once(sink, 'drain');
          received += chunk.length;
          progress.add(chunk.length);
        }
      } finally {
        await new Promise((resolve, reject) => {
          sink.end((error) => (error ? reject(error) : resolve()));
        });
      }

      const needed = span - have;
      if (received < needed) {
        throw new DownloadError(`short read: ${received} of ${needed} bytes`);
      }
      return;
    } catch (error) {
      if (attempt >= retries) {
        throw new DownloadError(`range ${start}-${end} failed: ${error.message}`);
      }
      await sleep(Math.min(2000, 250 * 2 ** attempt));
    }
  }
}

async function resolveRanges(statePath, url, total, fresh, resume) {
  if (resume) {
    try {
      const saved = JSON.parse(await fsp.readFile(statePath, 'utf8'));
      if (
        saved.url === url &&
        saved.total === total &&
        Array.isArray(saved.ranges) &&
        saved.ranges.length > 0
      ) {
        return saved.ranges.map((range) => ({ start: Number(range.start), end: Number(range.end) }));
      }
    } catch {
      /* no usable state; rewrite below */
    }
  }
  await fsp.rm(statePath, { force: true });
  await fsp.writeFile(statePath, `${JSON.stringify({ url, total, ranges: fresh }, null, 2)}\n`);
  return fresh;
}

async function fetchSingle(url, dest, total, context) {
  const progress = new Progress(total, context.stream, !context.showProgress);
  const partial = `${dest}.part`;

  const response = await fetch(url, {
    headers: { 'user-agent': USER_AGENT, 'accept-encoding': 'identity' },
    redirect: 'follow',
    signal: context.timeout > 0 ? AbortSignal.timeout(context.timeout) : undefined,
  });
  if (!response.ok) {
    throw new DownloadError(`HTTP ${response.status} ${response.statusText} for ${url}`);
  }

  const sink = fs.createWriteStream(partial);
  try {
    for await (const chunk of response.body) {
      if (!sink.write(chunk)) await once(sink, 'drain');
      progress.add(chunk.length);
    }
  } finally {
    await new Promise((resolve, reject) => {
      sink.end((error) => (error ? reject(error) : resolve()));
    });
  }

  progress.total = progress.total || progress.done;
  progress.finish();
  await fsp.rename(partial, dest);
  await fsp.rm(context.statePath, { force: true });
  return dest;
}

/**
 * Download `url` to `dest` using up to `parts` parallel connections.
 *
 * `dest` may be a directory or a file path; when omitted the filename comes
 * from the server. Returns the path written.
 */
export async function fetchFile(url, options = {}) {
  const parts = options.parts ?? 8;
  const resume = options.resume !== false;
  const showProgress = options.showProgress !== false;
  const stream = options.stream || process.stderr;
  const minChunk = options.minChunk ?? DEFAULT_MIN_CHUNK;
  const timeout = options.timeout ?? 0;

  const info = await probe(url, { timeout });

  let dest = options.dest || guessFilename(url, info.headers);
  dest = path.resolve(dest);
  try {
    if ((await fsp.stat(dest)).isDirectory()) dest = path.join(dest, guessFilename(url, info.headers));
  } catch {
    /* does not exist yet, that is fine */
  }
  await fsp.mkdir(path.dirname(dest), { recursive: true });

  const statePath = `${dest}${STATE_SUFFIX}`;
  if (!resume) await fsp.rm(statePath, { force: true });

  if (!info.ranges) {
    return fetchSingle(url, dest, info.total, { statePath, showProgress, stream, timeout });
  }

  const wanted = Math.max(1, Math.min(parts, Math.floor(info.total / Math.max(minChunk, 1)) || 1));
  const ranges = await resolveRanges(
    statePath,
    url,
    info.total,
    splitRanges(info.total, wanted),
    resume,
  );

  const partFiles = ranges.map((_, index) => `${dest}.part${index}`);
  if (!resume) await Promise.all(partFiles.map((file) => fsp.rm(file, { force: true })));

  const progress = new Progress(info.total, stream, !showProgress);
  for (let i = 0; i < ranges.length; i += 1) {
    const existing = await sizeOf(partFiles[i]);
    progress.done += Math.min(existing, ranges[i].end - ranges[i].start + 1);
  }

  const results = await Promise.allSettled(
    ranges.map((range, index) =>
      fetchRange(url, range.start, range.end, partFiles[index], progress, { timeout }),
    ),
  );
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) {
    progress.finish();
    throw failure.reason;
  }

  const out = fs.createWriteStream(dest);
  try {
    for (const part of partFiles) {
      for await (const chunk of fs.createReadStream(part)) {
        if (!out.write(chunk)) await once(out, 'drain');
      }
    }
  } finally {
    await new Promise((resolve, reject) => {
      out.end((error) => (error ? reject(error) : resolve()));
    });
  }

  await Promise.all(partFiles.map((file) => fsp.rm(file, { force: true })));
  await fsp.rm(statePath, { force: true });

  progress.finish();
  return dest;
}
