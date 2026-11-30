import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { buildSteps, cleanError, PROGRESS_PREFIX } from './ytdlp.js';

const VIDEO_EXT = new Set(['mp4', 'mkv', 'webm', 'mov', 'm4v', 'flv', 'avi']);
const AUDIO_EXT = new Set(['m4a', 'mp3', 'opus', 'ogg', 'oga', 'flac', 'wav', 'aac']);
const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'avif']);

const settings = {
  cookieBrowsers: ['none', 'safari', 'chrome', 'firefox', 'edge', 'brave', 'chromium', 'opera', 'vivaldi'],
};

function kindOf(name) {
  const ext = path.extname(name).slice(1).toLowerCase();
  if (VIDEO_EXT.has(ext)) return 'video';
  if (AUDIO_EXT.has(ext)) return 'audio';
  if (IMAGE_EXT.has(ext)) return 'thumbnail';
  return 'file';
}

function parseNumber(value) {
  if (!value || value === 'NA' || value === 'None') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** One download at a time keeps the queue honest and the progress readable. */
export class JobManager {
  #jobs = new Map();
  #order = [];
  #queue = [];
  #active = null;

  constructor({ tools, outDir, jsRuntime = false }) {
    this.tools = tools;
    this.outDir = outDir;
    this.jsRuntime = jsRuntime;
  }

  list() {
    return this.#order.map((id) => this.#jobs.get(id)).filter(Boolean).map(toPublic);
  }

  get(id) {
    const job = this.#jobs.get(id);
    return job ? toPublic(job) : null;
  }

  has(id) {
    return this.#jobs.has(id);
  }

  add(input) {
    const options = {
      mode: ['video', 'audio', 'thumbnail'].includes(input.mode) ? input.mode : 'video',
      height: Number(input.height) || 0,
      codec: ['h264', 'vp9', 'av1'].includes(input.codec) ? input.codec : '',
      audioFormat: ['m4a', 'mp3', 'opus', 'best'].includes(input.audioFormat) ? input.audioFormat : 'm4a',
      thumbnailFormat: ['original', 'png', 'jpeg'].includes(input.thumbnailFormat)
        ? input.thumbnailFormat
        : 'original',
      thumbnail: Boolean(input.thumbnail),
      audioToo: Boolean(input.audioToo),
      playlist: Boolean(input.playlist),
      cookies: settings.cookieBrowsers.includes(input.cookies) ? input.cookies : 'none',
    };

    const job = {
      id: randomUUID(),
      url: String(input.url || ''),
      videoId: String(input.videoId || ''),
      title: String(input.title || input.url || 'Download'),
      uploader: String(input.uploader || ''),
      options,
      status: 'queued',
      stage: 'waiting',
      percent: 0,
      downloaded: 0,
      total: 0,
      speed: 0,
      eta: null,
      files: [],
      log: [],
      error: null,
      createdAt: Date.now(),
      startedAt: 0,
      finishedAt: 0,
      child: null,
    };

    this.#jobs.set(job.id, job);
    this.#order.push(job.id);
    this.#queue.push(job);
    // Fire and forget: an unhandled rejection would take the whole server down.
    this.#pump().catch(() => {});
    return toPublic(job);
  }

  cancel(id) {
    const job = this.#jobs.get(id);
    if (!job) return null;
    if (job.status === 'queued') {
      const index = this.#queue.indexOf(job);
      if (index >= 0) this.#queue.splice(index, 1);
      job.status = 'cancelled';
      job.stage = 'cancelled';
      job.finishedAt = Date.now();
      return toPublic(job);
    }
    if (job.status === 'running' && job.child) {
      job.cancelRequested = true;
      job.child.kill('SIGTERM');
    }
    return toPublic(job);
  }

  remove(id) {
    const job = this.#jobs.get(id);
    if (!job) return false;
    if (job.status === 'running') return false;
    this.#jobs.delete(id);
    this.#order = this.#order.filter((entry) => entry !== id);
    return true;
  }

  async #pump() {
    if (this.#active) return;
    const job = this.#queue.shift();
    if (!job) return;
    this.#active = job;
    try {
      await this.#run(job);
    } catch (error) {
      job.status = 'error';
      job.stage = 'failed';
      job.error = error.message;
      job.finishedAt = Date.now();
    } finally {
      this.#active = null;
      job.child = null;
      if (job.status === 'running') {
        job.status = 'error';
        job.error = job.error || 'Stopped unexpectedly';
      }
      job.finishedAt = job.finishedAt || Date.now();
      this.#pump().catch(() => {});
    }
  }

  async #run(job) {
    if (!this.tools.ytdlp || !this.tools.ffmpeg) {
      throw new Error('yt-dlp and ffmpeg are required — run `node youtube/setup.js`');
    }
    await mkdir(this.outDir, { recursive: true });

    const steps = buildSteps(job.options, {
      ffmpeg: this.tools.ffmpeg,
      outDir: this.outDir,
      url: job.url,
      jsRuntime: this.jsRuntime,
    });

    job.status = 'running';
    job.startedAt = Date.now();
    job.stage = steps[0].label;
    const before = await this.#snapshot();

    for (const [index, step] of steps.entries()) {
      job.stage = step.label;
      job.percent = 0;
      job.downloaded = 0;
      job.total = 0;
      job.speed = 0;
      job.eta = null;
      const share = 100 / steps.length;
      const base = index * share;

      const result = await this.#spawnStep(job, step, base, share);
      if (result !== 0) {
        if (job.cancelRequested) {
          job.status = 'cancelled';
          job.stage = 'cancelled';
          return;
        }
        throw new Error(job.lastError || `yt-dlp exited with code ${result}`);
      }
    }

    job.files = await this.#collectFiles(job, before);
    job.status = 'done';
    job.stage = 'done';
    job.percent = 100;
    job.speed = 0;
    job.eta = 0;
  }

  #spawnStep(job, step, base, share) {
    return new Promise((resolve, reject) => {
      const child = spawn(this.tools.ytdlp, step.args, { stdio: ['ignore', 'pipe', 'pipe'] });
      job.child = child;
      let stderrTail = '';

      const handleLine = (line) => {
        const text = line.trim();
        if (!text) return;
        if (text.startsWith(PROGRESS_PREFIX)) {
          const [downloaded, total, estimate, speed, eta, fragIndex, fragCount] = text
            .slice(PROGRESS_PREFIX.length)
            .split('|');
          const done = parseNumber(downloaded) || 0;
          const size = parseNumber(total) || parseNumber(estimate) || 0;
          const fragments = parseNumber(fragCount) || 0;
          const fragmentIndex = parseNumber(fragIndex) || 0;
          const ratio = size > 0 ? done / size : fragments > 0 ? fragmentIndex / fragments : null;
          job.downloaded = done;
          job.total = size;
          job.speed = parseNumber(speed) || 0;
          job.eta = parseNumber(eta);
          if (ratio !== null) job.percent = Math.min(100, Math.max(0, base + ratio * share));
          return;
        }
        job.log.push(text);
        if (job.log.length > 60) job.log.splice(0, job.log.length - 60);
        if (/^\[(Merger|ExtractAudio|VideoConvertor|Metadata|FixupM3u8|Fixup)/.test(text)) {
          job.stage = text.slice(1, text.indexOf(']')).toLowerCase();
        }
        if (/^\[download\] Destination:/.test(text)) job.stage = step.label;
      };

      for (const stream of [child.stdout, child.stderr]) {
        let rest = '';
        stream.on('data', (chunk) => {
          const text = rest + chunk.toString('utf8');
          const lines = text.split('\n');
          rest = lines.pop() ?? '';
          for (const line of lines) handleLine(line);
          if (stream === child.stderr) {
            stderrTail = (stderrTail + chunk.toString('utf8')).slice(-8000);
          }
        });
      }

      child.on('error', (error) => reject(error));
      child.on('close', (code) => {
        if (code !== 0) job.lastError = cleanError(stderrTail) || job.lastError;
        resolve(code);
      });
    });
  }

  /** Names and mtimes of what is already in the output folder, so a job reports only its own work. */
  async #snapshot() {
    const map = new Map();
    try {
      for (const entry of await readdir(this.outDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const info = await stat(path.join(this.outDir, entry.name)).catch(() => null);
        if (info) map.set(entry.name, info.mtimeMs);
      }
    } catch {
      /* the folder does not exist yet */
    }
    return map;
  }

  /** Whatever yt-dlp wrote for this video: the media file, its thumbnail, extra audio. */
  async #collectFiles(job, before = new Map()) {
    let entries = [];
    try {
      entries = await readdir(this.outDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const tag = job.videoId ? `[${job.videoId}]` : null;
    const tagged = [];
    const written = [];

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const name = entry.name;
      if (name.endsWith('.part') || name.endsWith('.ytdl') || name.endsWith('.json')) continue;
      let info;
      try {
        info = await stat(path.join(this.outDir, name));
      } catch {
        continue;
      }
      const record = { name, bytes: info.size, mtime: info.mtimeMs };
      if (before.get(name) !== info.mtimeMs) written.push(record);
      if (tag && name.includes(tag)) tagged.push(record);
    }

    // yt-dlp skips a file it already downloaded, so "what this job wrote" is not
    // enough — but the files of this video are, filtered to what was asked for.
    const pool = new Map();
    for (const file of [...tagged, ...written]) pool.set(file.name, file);
    const writtenNames = new Set(written.map((file) => file.name));

    // One bucket per thing the job asked for: within a bucket a freshly written
    // file beats an older one for the same video (a stale .png next to a new .webp).
    let picked = [];
    for (const matches of expectedKinds(job.options)) {
      const candidates = [...pool.values()].filter((file) => matches(file.name));
      if (!candidates.length) continue;
      const fresh = candidates.filter((file) => writtenNames.has(file.name));
      picked.push(...(fresh.length ? fresh : candidates));
    }
    if (!picked.length) picked = written.length ? written : tagged;

    return picked
      .sort((a, b) => a.mtime - b.mtime)
      .map((file) => ({
        name: file.name,
        bytes: file.bytes,
        kind: kindOf(file.name),
        label: file.name.replace(/\.[^.]+$/, '').replace(/\s*\[[^\]]+\]$/, ''),
      }));
  }
}

/** Does this thumbnail file have the extension the job asked for? */
function thumbFormatMatches(format, name) {
  const lower = name.toLowerCase();
  if (format === 'png') return lower.endsWith('.png');
  if (format === 'jpeg') return lower.endsWith('.jpg') || lower.endsWith('.jpeg');
  // "original" is whatever the site served — anything but the converted types.
  return !lower.endsWith('.png') && !lower.endsWith('.jpg') && !lower.endsWith('.jpeg');
}

/**
 * One matcher per file the job is expected to leave behind. Keeps an audio job
 * from listing a video, and a fresh .webp from dragging an old .png with it.
 */
function expectedKinds(options) {
  const audio = (name) => {
    if (kindOf(name) !== 'audio') return false;
    if (!options.audioFormat || options.audioFormat === 'best') return true;
    return name.toLowerCase().endsWith(`.${options.audioFormat}`);
  };
  const thumbnail = (name) =>
    kindOf(name) === 'thumbnail' && thumbFormatMatches(options.thumbnailFormat, name);

  if (options.mode === 'thumbnail') return [thumbnail];

  if (options.mode === 'audio') {
    return options.thumbnail ? [audio, thumbnail] : [audio];
  }

  const list = [(name) => kindOf(name) === 'video'];
  if (options.audioToo) {
    list.push((name) => kindOf(name) === 'audio' && name.toLowerCase().endsWith('.mp3'));
  }
  if (options.thumbnail) list.push(thumbnail);
  return list;
}

function toPublic(job) {
  return {
    id: job.id,
    url: job.url,
    videoId: job.videoId,
    title: job.title,
    uploader: job.uploader,
    mode: job.options.mode,
    options: job.options,
    status: job.status,
    stage: job.stage,
    percent: Math.round((job.percent || 0) * 10) / 10,
    downloaded: job.downloaded,
    total: job.total,
    speed: job.speed,
    eta: job.eta,
    files: job.files,
    error: job.error,
    log: job.log.slice(-12),
    createdAt: job.createdAt,
    finishedAt: job.finishedAt,
  };
}
