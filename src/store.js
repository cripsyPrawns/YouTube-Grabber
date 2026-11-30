/**
 * A small JSON-backed queue of things to fetch when the link goes quiet.
 * Writes are atomic (temp file plus rename) so a crash cannot corrupt it.
 */

import fsp from 'node:fs/promises';
import path from 'node:path';

export class Queue {
  constructor(file) {
    this.file = file;
    this.jobs = [];
  }

  static async open(file) {
    const queue = new Queue(file);
    await queue.load();
    return queue;
  }

  async load() {
    try {
      const parsed = JSON.parse(await fsp.readFile(this.file, 'utf8'));
      this.jobs = Array.isArray(parsed.jobs) ? parsed.jobs : [];
    } catch {
      this.jobs = [];
    }
    return this;
  }

  async save() {
    await fsp.mkdir(path.dirname(path.resolve(this.file)), { recursive: true });
    const temp = `${this.file}.tmp`;
    await fsp.writeFile(temp, `${JSON.stringify({ jobs: this.jobs }, null, 2)}\n`);
    await fsp.rename(temp, this.file);
  }

  nextId() {
    return this.jobs.reduce((max, job) => Math.max(max, job.id), 0) + 1;
  }

  async add(url, dest) {
    const now = new Date().toISOString();
    const job = {
      id: this.nextId(),
      url,
      dest,
      status: 'pending',
      bytes: 0,
      error: null,
      created: now,
      updated: now,
    };
    this.jobs.push(job);
    await this.save();
    return job;
  }

  nextPending() {
    return this.jobs.find((job) => job.status === 'pending') || null;
  }

  async setStatus(id, status, patch = {}) {
    const job = this.jobs.find((entry) => entry.id === id);
    if (!job) return null;
    job.status = status;
    Object.assign(job, patch);
    job.updated = new Date().toISOString();
    await this.save();
    return job;
  }

  list(status) {
    return status ? this.jobs.filter((job) => job.status === status) : this.jobs.slice();
  }

  counts() {
    const totals = {};
    for (const job of this.jobs) totals[job.status] = (totals[job.status] || 0) + 1;
    return totals;
  }

  /** Put failed jobs (or one job) back in the queue with their progress cleared. */
  async reset(id) {
    let changed = 0;
    for (const job of this.jobs) {
      const matches = id === undefined ? job.status === 'failed' : job.id === id;
      if (!matches) continue;
      job.status = 'pending';
      job.error = null;
      job.bytes = 0;
      job.updated = new Date().toISOString();
      changed += 1;
    }
    if (changed > 0) await this.save();
    return changed;
  }

  async clearFinished() {
    const before = this.jobs.length;
    this.jobs = this.jobs.filter((job) => job.status !== 'done' && job.status !== 'failed');
    const removed = before - this.jobs.length;
    if (removed > 0) await this.save();
    return removed;
  }
}
