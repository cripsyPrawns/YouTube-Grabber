import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { DownloadError, fetchFile, humanBytes } from './downloader.js';
import { LinkMeter, mbps } from './monitor.js';
import { Queue } from './store.js';

const VERSION = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;

const DEFAULT_DIR = path.join(os.homedir(), 'Downloads', 'idlecache');
const DEFAULT_DB = path.join(os.homedir(), '.idlecache', 'queue.json');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class UsageError extends Error {}

async function downloadDir() {
  const dir = process.env.IDLECACHE_DIR || DEFAULT_DIR;
  // Created eagerly: fetchFile treats an existing path as a directory and a
  // missing one as a filename, so an uncreated default would become a file.
  await fsp.mkdir(dir, { recursive: true });
  return dir;
}

function defaultDb() {
  return process.env.IDLECACHE_DB || DEFAULT_DB;
}

function parseOptions(args, spec) {
  const values = {};
  const positional = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (!arg.startsWith('-') || arg === '-') {
      positional.push(arg);
      continue;
    }

    let name = arg;
    let inline = null;
    const equals = arg.indexOf('=');
    if (equals > 0) {
      name = arg.slice(0, equals);
      inline = arg.slice(equals + 1);
    }

    const option = spec[name];
    if (!option) throw new UsageError(`unknown option ${name}`);

    if (option.kind === 'boolean') {
      values[option.key] = true;
      continue;
    }

    let value = inline;
    if (value === null) {
      i += 1;
      if (i >= args.length) throw new UsageError(`option ${name} needs a value`);
      value = args[i];
    }
    if (option.kind === 'number') {
      const parsed = Number(value);
      if (!Number.isFinite(parsed)) throw new UsageError(`option ${name} needs a number`);
      values[option.key] = parsed;
    } else {
      values[option.key] = value;
    }
  }

  return { values, positional };
}

const FETCH_OPTIONS = {
  '-o': { key: 'output', kind: 'string' },
  '--output': { key: 'output', kind: 'string' },
  '-c': { key: 'connections', kind: 'number' },
  '--connections': { key: 'connections', kind: 'number' },
  '--timeout': { key: 'timeout', kind: 'number' },
  '--no-resume': { key: 'noResume', kind: 'boolean' },
};

const QUEUE_ADD_OPTIONS = {
  '-o': { key: 'output', kind: 'string' },
  '--output': { key: 'output', kind: 'string' },
  '--db': { key: 'db', kind: 'string' },
};

const QUEUE_LIST_OPTIONS = {
  '--status': { key: 'status', kind: 'string' },
  '--db': { key: 'db', kind: 'string' },
};

const QUEUE_RESET_OPTIONS = {
  '--db': { key: 'db', kind: 'string' },
};

const QUEUE_CLEAR_OPTIONS = {
  '--db': { key: 'db', kind: 'string' },
};

const DAEMON_OPTIONS = {
  '-i': { key: 'interface', kind: 'string' },
  '--interface': { key: 'interface', kind: 'string' },
  '--idle-mbps': { key: 'idleMbps', kind: 'number' },
  '--interval': { key: 'interval', kind: 'number' },
  '-c': { key: 'connections', kind: 'number' },
  '--connections': { key: 'connections', kind: 'number' },
  '--timeout': { key: 'timeout', kind: 'number' },
  '--once': { key: 'once', kind: 'boolean' },
  '--db': { key: 'db', kind: 'string' },
};

const METER_OPTIONS = {
  '-i': { key: 'interface', kind: 'string' },
  '--interface': { key: 'interface', kind: 'string' },
  '--interval': { key: 'interval', kind: 'number' },
};

async function cmdFetch(args) {
  const { values, positional } = parseOptions(args, FETCH_OPTIONS);
  const url = positional[0];
  if (!url) throw new UsageError('fetch needs a URL');

  const file = await fetchFile(url, {
    dest: values.output || (await downloadDir()),
    parts: values.connections ?? 8,
    resume: !values.noResume,
    timeout: (values.timeout ?? 0) * 1000,
  });
  const stat = await fsp.stat(file);
  process.stdout.write(`${file}  (${humanBytes(stat.size)})\n`);
  return 0;
}

async function cmdQueueAdd(args) {
  const { values, positional } = parseOptions(args, QUEUE_ADD_OPTIONS);
  const url = positional[0];
  if (!url) throw new UsageError('queue add needs a URL');

  const queue = await Queue.open(values.db || defaultDb());
  const job = await queue.add(url, values.output || (await downloadDir()));
  process.stdout.write(`queued #${job.id} -> ${job.dest}\n  ${job.url}\n`);
  return 0;
}

async function cmdQueueList(args) {
  const { values } = parseOptions(args, QUEUE_LIST_OPTIONS);
  const queue = await Queue.open(values.db || defaultDb());
  const jobs = queue.list(values.status);

  if (jobs.length === 0) {
    process.stdout.write('queue is empty\n');
    return 0;
  }

  process.stdout.write(`${'ID'.padStart(4)}  ${'STATUS'.padEnd(8)} ${'BYTES'.padStart(10)}  DEST\n`);
  for (const job of jobs) {
    const size = humanBytes(job.bytes || 0).padStart(10);
    process.stdout.write(`${String(job.id).padStart(4)}  ${job.status.padEnd(8)} ${size}  ${job.dest}\n`);
    if (job.error) process.stdout.write(`      error: ${job.error}\n`);
  }
  const counts = queue.counts();
  process.stdout.write(
    `\n${Object.entries(counts)
      .sort()
      .map(([name, count]) => `${name}=${count}`)
      .join(', ')}\n`,
  );
  return 0;
}

async function cmdQueueReset(args) {
  const { values, positional } = parseOptions(args, QUEUE_RESET_OPTIONS);
  const queue = await Queue.open(values.db || defaultDb());
  const id = positional[0] === undefined ? undefined : Number(positional[0]);
  if (positional[0] !== undefined && !Number.isFinite(id)) {
    throw new UsageError('queue reset needs a numeric id');
  }
  const changed = await queue.reset(id);
  process.stdout.write(`requeued ${changed} job(s)\n`);
  return 0;
}

async function cmdQueueClear(args) {
  const { values } = parseOptions(args, QUEUE_CLEAR_OPTIONS);
  const queue = await Queue.open(values.db || defaultDb());
  const removed = await queue.clearFinished();
  process.stdout.write(`removed ${removed} job(s)\n`);
  return 0;
}

async function cmdQueue(args) {
  const [sub, ...rest] = args;
  switch (sub) {
    case 'add':
      return cmdQueueAdd(rest);
    case 'list':
      return cmdQueueList(rest);
    case 'reset':
      return cmdQueueReset(rest);
    case 'clear':
      return cmdQueueClear(rest);
    default:
      throw new UsageError('queue needs one of: add, list, reset, clear');
  }
}

async function cmdDaemon(args) {
  const { values } = parseOptions(args, DAEMON_OPTIONS);

  const queue = await Queue.open(values.db || defaultDb());
  const meter = await new LinkMeter(values.interface).init();
  const threshold = ((values.idleMbps ?? 2) * 1_000_000) / 8;
  const interval = values.interval ?? 2;
  const connections = values.connections ?? 8;
  const timeout = (values.timeout ?? 0) * 1000;
  const once = Boolean(values.once);

  // A job left "running" by a crash or a kill would otherwise never run again.
  for (const stale of queue.list('running')) {
    await queue.setStatus(stale.id, 'pending');
  }

  let active = null;
  const shutdown = async () => {
    if (active) {
      try {
        await queue.setStatus(active.job.id, 'pending');
      } catch {
        /* nothing useful to do while exiting */
      }
    }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  const measuring = await meter.available();
  if (measuring) {
    process.stdout.write(
      `idlecache: ${meter.iface}, starting jobs while the link is below ` +
        `${(threshold * 8) / 1_000_000} Mbps (sampled every ${interval}s)\n`,
    );
    await meter.sample();
    await sleep(interval * 1000);
  } else {
    process.stderr.write(
      `idlecache: cannot read counters for ${meter.iface}; ` +
        'jobs start as soon as they are queued\n',
    );
  }

  for (;;) {
    if (active) {
      const current = active;
      await current.promise;
      if (current.result.error) {
        await queue.setStatus(current.job.id, 'failed', { error: current.result.error.message });
        process.stdout.write(`failed #${current.job.id}: ${current.result.error.message}\n`);
      } else {
        await queue.setStatus(current.job.id, 'done', { bytes: current.result.bytes });
        process.stdout.write(
          `done   #${current.job.id}: ${current.result.file} (${humanBytes(current.result.bytes)})\n`,
        );
      }
      active = null;
      if (once) return 0;
    }

    let rate = null;
    if (measuring) {
      rate = await meter.rate(interval);
      if (rate === null) rate = 0;
      if (!once && rate >= threshold) continue;
    }

    const job = queue.nextPending();
    if (!job) {
      if (once) {
        process.stdout.write('nothing queued\n');
        return 0;
      }
      if (!measuring) await sleep(interval * 1000);
      continue;
    }

    const label = measuring && rate !== null ? `  (link at ${mbps(rate).toFixed(2)} Mbps)` : '';
    process.stdout.write(`start  #${job.id}: ${job.url}${label}\n`);
    await queue.setStatus(job.id, 'running');

    const current = { job, promise: null, result: null };
    current.promise = (async () => {
      try {
        const file = await fetchFile(job.url, {
          dest: job.dest,
          parts: connections,
          resume: true,
          showProgress: false,
          timeout,
        });
        const stat = await fsp.stat(file);
        current.result = { file, bytes: stat.size, error: null };
      } catch (error) {
        current.result = { error };
      }
    })();
    active = current;
  }
}

async function cmdMeter(args) {
  const { values } = parseOptions(args, METER_OPTIONS);
  const meter = await new LinkMeter(values.interface).init();
  const interval = values.interval ?? 1;

  if (!(await meter.available())) {
    process.stderr.write(`idlecache: cannot read counters for ${meter.iface}\n`);
    return 1;
  }

  await meter.sample();
  process.stderr.write(`link: ${meter.iface}  (ctrl-c to stop)\n`);

  for (;;) {
    const rate = await meter.rate(interval);
    if (rate === null) continue;
    const line = `${humanBytes(rate).padStart(10)}/s   ${mbps(rate).toFixed(2).padStart(7)} Mbps`;
    process.stdout.write(process.stdout.isTTY ? `\r${line}   ` : `${line}\n`);
  }
}

const USAGE = `idlecache — download big files faster, and prefetch while the link is idle

Usage:
  idlecache fetch <url> [-o PATH] [-c N] [--no-resume] [--timeout S]
  idlecache queue add <url> [-o PATH] [--db PATH]
  idlecache queue list [--status STATE] [--db PATH]
  idlecache queue reset [ID] [--db PATH]
  idlecache queue clear [--db PATH]
  idlecache daemon [-i IFACE] [--idle-mbps N] [--interval S] [-c N] [--once] [--db PATH]
  idlecache meter [-i IFACE] [--interval S]

  fetch   download now, splitting the file across N connections (default 8)
  queue   line URLs up for later
  daemon  fetch queued URLs whenever the link drops below --idle-mbps
  meter   print live link throughput, so you can see when it is idle

Files land in ~/Downloads/idlecache unless -o says otherwise.
The queue lives in ~/.idlecache/queue.json.
`;

export async function main(argv) {
  const [command, ...rest] = argv;

  try {
    switch (command) {
      case 'fetch':
        return await cmdFetch(rest);
      case 'queue':
        return await cmdQueue(rest);
      case 'daemon':
        return await cmdDaemon(rest);
      case 'meter':
        return await cmdMeter(rest);
      case '-v':
      case '--version':
        process.stdout.write(`idlecache ${VERSION}\n`);
        return 0;
      case '-h':
      case '--help':
      case 'help':
      case undefined:
        process.stdout.write(USAGE);
        return 0;
      default:
        process.stderr.write(`idlecache: unknown command '${command}'\n\n${USAGE}`);
        return 2;
    }
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`idlecache: ${error.message}\n`);
      return 2;
    }
    if (error instanceof DownloadError) {
      process.stderr.write(`idlecache: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
}
