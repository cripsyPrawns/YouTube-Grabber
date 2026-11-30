import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildArgs, clampToPlan, describe, normalizeSettings } from './pipeline.js';

/**
 * One render at a time. ffmpeg already uses every core it can, so running two
 * would halve both — a queue is honest about that instead of pretending.
 */
export class EnhanceManager {
  #jobs = new Map();
  #order = [];
  #queue = [];
  #active = null;

  constructor({ tools, mediaDir, jobsFile = null, onSettled = null }) {
    this.tools = tools;
    this.mediaDir = mediaDir;
    this.jobsFile = jobsFile;
    /** Called once a job leaves the queue, whatever the outcome. */
    this.onSettled = onSettled;
  }

  /** Re-read the renders from the last session so they survive a restart. */
  async load() {
    if (!this.jobsFile) return;
    let raw;
    try {
      raw = JSON.parse(await readFile(this.jobsFile, 'utf8'));
    } catch {
      return;
    }
    for (const entry of Array.isArray(raw?.jobs) ? raw.jobs : []) {
      if (!entry?.id || !entry.source?.file) continue;
      const job = { ...entry, child: null };
      if (job.status === 'running' || job.status === 'queued') {
        job.status = 'error';
        job.stage = 'failed';
        job.error = 'Interrupted when the app restarted';
        job.finishedAt = Date.now();
      }
      this.#jobs.set(job.id, job);
      this.#order.push(job.id);
    }
  }

  async #save() {
    if (!this.jobsFile) return;
    const jobs = this.#order
      .map((id) => this.#jobs.get(id))
      .filter(Boolean)
      .slice(-30)
      .map(({ child, ...rest }) => rest);
    const temp = `${this.jobsFile}.${process.pid}.tmp`;
    try {
      await writeFile(temp, `${JSON.stringify({ jobs }, null, 2)}\n`);
      await rename(temp, this.jobsFile);
    } catch {
      /* a lost history is not worth failing a render over */
    }
  }

  list() {
    return this.#order.map((id) => this.#jobs.get(id)).filter(Boolean).map(toPublic);
  }

  get(id) {
    const job = this.#jobs.get(id);
    return job ? toPublic(job) : null;
  }

  raw(id) {
    return this.#jobs.get(id) || null;
  }

  has(id) {
    return this.#jobs.has(id);
  }

  latestForSource(sourceId) {
    for (let index = this.#order.length - 1; index >= 0; index -= 1) {
      const job = this.#jobs.get(this.#order[index]);
      if (job && job.source.id === sourceId && job.status === 'done') return toPublic(job);
    }
    return null;
  }

  /** Throws when the plan or the source cannot support the render. */
  add({ source, settings, plan, owner = '', minutes = 0 }) {
    if (!source?.file) throw new Error('Pick a video first');
    const { settings: allowed, notes } = clampToPlan(settings, plan);

    const job = {
      id: randomUUID(),
      source: {
        id: source.id,
        name: source.name,
        file: source.file,
        info: source.info,
        seconds: source.info?.duration || 0,
      },
      settings: allowed,
      owner,
      minutes,
      maxHeight: plan.maxHeight,
      refunded: false,
      notes,
      status: 'queued',
      stage: 'waiting',
      percent: 0,
      speed: 0,
      frames: 0,
      eta: null,
      output: null,
      outputBytes: 0,
      summary: '',
      error: null,
      log: [],
      createdAt: Date.now(),
      startedAt: 0,
      finishedAt: 0,
      child: null,
      cancelRequested: false,
    };

    this.#jobs.set(job.id, job);
    this.#order.push(job.id);
    this.#queue.push(job);
    this.#save();
    this.#pump();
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

  /** The part of a finished job that matters once the render is on disk. */
  #finish(job, patch) {
    Object.assign(job, patch, { finishedAt: Date.now(), child: null });
    this.#save();
  }

  async #pump() {
    if (this.#active) return;
    const job = this.#queue.shift();
    if (!job) return;
    this.#active = job;
    try {
      await this.#run(job);
    } catch (error) {
      job.error = job.error || error.message;
      this.#finish(job, { status: 'error', stage: 'failed', percent: job.percent });
    } finally {
      this.#active = null;
      if (job.status === 'running') {
        this.#finish(job, { status: 'error', stage: 'failed' });
        job.error = job.error || 'Stopped unexpectedly';
      }
      await this.onSettled?.(job).catch(() => {});
      this.#pump();
    }
  }

  async #run(job) {
    if (!this.tools.ffmpeg) throw new Error('ffmpeg is missing — run `node youtube/setup.js`');
    await mkdir(this.mediaDir, { recursive: true });

    const input = path.join(this.mediaDir, job.source.file);
    await stat(input); // throws a readable error if the upload vanished

    const outputName = `${job.id}.mp4`;
    const output = path.join(this.mediaDir, outputName);
    const { args, built, estimated } = buildArgs({
      input,
      output,
      info: job.source.info,
      settings: job.settings,
      maxHeight: job.maxHeight || 2160,
    });

    job.summary = describe(job.settings, built);
    job.render = {
      width: built.size.width,
      height: built.size.height,
      fps: built.fps,
      frames: built.frames,
      seconds: built.seconds,
      estimated,
    };
    job.status = 'running';
    job.startedAt = Date.now();
    job.stage = 'enhancing';

    const code = await this.#spawn(job, args, built.seconds);
    if (job.cancelRequested) {
      await unlink(output).catch(() => {});
      this.#finish(job, { status: 'cancelled', stage: 'cancelled' });
      return;
    }
    if (code !== 0) {
      await unlink(output).catch(() => {});
      throw new Error(job.error || `ffmpeg exited with code ${code}`);
    }

    const info = await stat(output);
    this.#finish(job, {
      status: 'done',
      stage: 'done',
      percent: 100,
      speed: 0,
      eta: 0,
      output: outputName,
      outputBytes: info.size,
    });
  }

  #spawn(job, args, seconds) {
    return new Promise((resolve, reject) => {
      const child = spawn(this.tools.ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      job.child = child;
      let stderrTail = '';

      const handleLine = (line) => {
        const [key, value] = line.split('=');
        if (!key || value === undefined) return;
        if (key === 'out_time_us' || key === 'out_time_ms') {
          const micros = Number(value);
          if (!Number.isFinite(micros) || micros < 0) return;
          const done = micros / 1e6;
          if (seconds > 0) job.percent = Math.min(99.5, Math.max(0, (done / seconds) * 100));
          job.doneSeconds = done;
          const left = seconds > 0 ? Math.max(0, seconds - done) : 0;
          job.eta = job.speed > 0 ? Math.round(left / job.speed) : null;
          return;
        }
        if (key === 'speed') {
          job.speed = Number(String(value).replace('x', '')) || 0;
          if (seconds > 0 && job.doneSeconds) {
            const left = Math.max(0, seconds - job.doneSeconds);
            job.eta = job.speed > 0 ? Math.round(left / job.speed) : null;
          }
          return;
        }
        if (key === 'frame') {
          job.frames = Number(value) || 0;
        }
      };

      let rest = '';
      child.stdout.on('data', (chunk) => {
        const text = rest + chunk.toString('utf8');
        const lines = text.split('\n');
        rest = lines.pop() ?? '';
        for (const line of lines) handleLine(line);
      });

      child.stderr.on('data', (chunk) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4000);
        const line = chunk.toString('utf8').trim();
        if (line) {
          job.log.push(...line.split('\n').filter(Boolean));
          if (job.log.length > 40) job.log.splice(0, job.log.length - 40);
        }
      });

      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0 && !job.cancelRequested) {
          job.error = cleanError(stderrTail) || `ffmpeg exited with code ${code}`;
        }
        resolve(code);
      });
    });
  }
}

/** ffmpeg's stderr is mostly info; keep the line that explains a failure. */
function cleanError(stderr) {
  const lines = String(stderr || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !/^(ffmpeg version|built with|configuration:|lib(av|sw|post)|Input #0|Output #0|  (Metadata|Duration|Stream|encoder|handler_name|major_brand|minor_version|compatible_brands|vendor_id|Side data))/.test(line));
  const interesting = lines.find((line) => /error|invalid|not found|unable|cannot|failed|no such|unknown/i.test(line));
  return (interesting || lines[0] || '').slice(0, 400);
}

function toPublic(job) {
  return {
    id: job.id,
    sourceId: job.source.id,
    sourceName: job.source.name,
    settings: job.settings,
    notes: job.notes,
    status: job.status,
    stage: job.stage,
    percent: Math.round((job.percent || 0) * 10) / 10,
    speed: Math.round((job.speed || 0) * 100) / 100,
    eta: job.eta,
    summary: job.summary,
    render: job.render || null,
    output: job.output,
    outputBytes: job.outputBytes,
    error: job.error,
    log: job.log.slice(-8),
    createdAt: job.createdAt,
    finishedAt: job.finishedAt,
  };
}
