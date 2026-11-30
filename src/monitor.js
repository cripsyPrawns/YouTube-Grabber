/**
 * Measure how busy the local network link is right now.
 *
 * Interface counters come from `netstat -ibn` on macOS, `/proc/net/dev` on
 * Linux, and `Get-NetAdapterStatistics` on Windows, then get differenced over
 * time to give a rate.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const platform = os.platform();
const isLinux = platform === 'linux';
const isWindows = platform === 'win32';

/** The interface carrying the default route. */
export async function defaultInterface() {
  if (isLinux) {
    try {
      const rows = fs.readFileSync('/proc/net/route', 'utf8').split('\n').slice(1);
      for (const row of rows) {
        const columns = row.trim().split(/\s+/);
        if (columns.length > 1 && columns[1] === '00000000') return columns[0];
      }
    } catch {
      /* fall through */
    }
  }
  if (isWindows) {
    try {
      // The interface holding the default route (0.0.0.0/0) with the lowest metric.
      const { stdout } = await exec('powershell', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "Get-NetRoute -DestinationPrefix '0.0.0.0/0' | Sort-Object RouteMetric | " +
          'Select-Object -First 1 -ExpandProperty InterfaceAlias',
      ]);
      const name = stdout.trim().split('\n')[0];
      if (name) return name;
    } catch {
      /* fall through */
    }
    return 'Wi-Fi';
  }
  try {
    const { stdout } = await exec('route', ['-n', 'get', 'default']);
    const match = /interface:\s*(\S+)/.exec(stdout);
    if (match) return match[1];
  } catch {
    /* fall through */
  }
  return 'en0';
}

function readLinux(iface) {
  try {
    for (const line of fs.readFileSync('/proc/net/dev', 'utf8').split('\n')) {
      if (!line.includes(':')) continue;
      const [name, rest] = line.split(':');
      if (name.trim() !== iface) continue;
      const columns = rest.trim().split(/\s+/);
      if (columns.length < 9) return null;
      return { rx: Number(columns[0]), tx: Number(columns[8]) };
    }
  } catch {
    /* fall through */
  }
  return null;
}

/** Cumulative bytes for one adapter, via PowerShell (no extra module needed). */
async function readWindows(iface) {
  try {
    const script =
      `$s = Get-NetAdapterStatistics -Name '${iface.replace(/'/g, "''")}' -ErrorAction Stop; ` +
      '"$($s.ReceivedBytes) $($s.SentBytes)"';
    const { stdout } = await exec('powershell', ['-NoProfile', '-NonInteractive', '-Command', script]);
    const [rx, tx] = stdout.trim().split(/\s+/).map(Number);
    if (!Number.isFinite(rx) || !Number.isFinite(tx)) return null;
    return { rx, tx };
  } catch {
    return null;
  }
}

async function readMacos(iface) {
  let stdout;
  try {
    ({ stdout } = await exec('netstat', ['-ibn']));
  } catch {
    return null;
  }

  let nameAt = -1;
  let inAt = -1;
  let outAt = -1;
  let width = -1;
  let best = null;

  for (const line of stdout.split('\n')) {
    const columns = line.trim().split(/\s+/);
    if (!columns.includes('Ibytes') || !columns.includes('Obytes')) continue;
    if (!columns.includes('Name')) continue;
    nameAt = columns.indexOf('Name');
    inAt = columns.indexOf('Ibytes');
    outAt = columns.indexOf('Obytes');
    width = columns.length;
    continue;
  }

  if (nameAt < 0) return null;

  for (const line of stdout.split('\n')) {
    const columns = line.trim().split(/\s+/);
    if (columns.length !== width || columns[nameAt] !== iface) continue;
    const rx = Number(columns[inAt]);
    const tx = Number(columns[outAt]);
    if (!Number.isFinite(rx) || !Number.isFinite(tx)) continue;
    // An interface shows up several times (IPv4, IPv6, link) with the same
    // interface-level counters repeated, so the largest reading is the truth.
    if (!best || rx > best.rx) best = { rx, tx };
  }

  return best;
}

/** Live throughput for one interface, in bytes per second. */
export class LinkMeter {
  constructor(interfaceName) {
    this.iface = interfaceName || null;
    this.previous = null;
    this.previousAt = null;
  }

  async init() {
    if (!this.iface) this.iface = await defaultInterface();
    return this;
  }

  async read() {
    if (isLinux) return readLinux(this.iface);
    if (isWindows) return readWindows(this.iface);
    return readMacos(this.iface);
  }

  async available() {
    return (await this.read()) !== null;
  }

  /** Bytes per second in and out since the previous sample, or null. */
  async sample() {
    const current = await this.read();
    const now = Date.now();
    if (!current) return null;
    if (!this.previous) {
      this.previous = current;
      this.previousAt = now;
      return null;
    }
    const elapsed = Math.max((now - this.previousAt) / 1000, 1e-6);
    const rx = Math.max(current.rx - this.previous.rx, 0) / elapsed;
    const tx = Math.max(current.tx - this.previous.tx, 0) / elapsed;
    this.previous = current;
    this.previousAt = now;
    return { rx, tx, total: rx + tx };
  }

  /** Total bytes per second, or null when it cannot be read. */
  async rate(minIntervalSeconds = 0) {
    if (minIntervalSeconds > 0 && this.previousAt !== null) {
      const waited = (Date.now() - this.previousAt) / 1000;
      if (waited < minIntervalSeconds) await sleep((minIntervalSeconds - waited) * 1000);
    }
    const sample = await this.sample();
    return sample === null ? null : sample.total;
  }
}

export function mbps(bytesPerSecond) {
  return (bytesPerSecond * 8) / 1_000_000;
}
