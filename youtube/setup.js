#!/usr/bin/env node
/**
 * Downloads yt-dlp and ffmpeg into youtube/tools/.
 * They are the two binaries the app cannot work without, and bundling them here
 * means no Homebrew, no Python and no system install — just `npm run yt`.
 *
 *   node youtube/setup.js
 *   node youtube/setup.js --dir "~/Library/Application Support/YouTube Grabber/tools"
 *
 * macOS, Linux and Windows are all covered; the right build is picked from
 * process.platform and process.arch. On Windows the files get their .exe suffix,
 * which is what youtube/lib/tools.js looks for when it starts them.
 */
import { chmod, mkdir, rename, stat } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isWindows } from '../lib/platform.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOLS_DIR, toolPath } from './lib/tools.js';

const RELEASE = 'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1';

const TARGETS = {
  'yt-dlp': {
    darwin: 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_macos',
    linux: {
      x64: 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux',
      arm64: 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux_aarch64',
      arm: 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux_armv7l',
    },
    win32: {
      x64: 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe',
      arm64: 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe',
    },
  },
  ffmpeg: {
    darwin: {
      arm64: `${RELEASE}/ffmpeg-darwin-arm64`,
      x64: `${RELEASE}/ffmpeg-darwin-x64`,
    },
    linux: {
      x64: `${RELEASE}/ffmpeg-linux-x64`,
      arm64: `${RELEASE}/ffmpeg-linux-arm64`,
      arm: `${RELEASE}/ffmpeg-linux-arm`,
    },
    win32: {
      x64: `${RELEASE}/ffmpeg-win32-x64`,
      arm64: `${RELEASE}/ffmpeg-win32-x64`,
    },
  },
};

function dirFromArgv() {
  const index = process.argv.indexOf('--dir');
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : null;
}

/** A tool's download URL. Exported so the Mac app build can fetch a second architecture. */
export function urlFor(tool, platform, arch) {
  const entry = TARGETS[tool]?.[platform];
  if (!entry) return null;
  if (typeof entry === 'string') return entry;
  return entry[arch] || entry.x64 || Object.values(entry)[0];
}

/** Download one tool to one path. Used here and by scripts/build-mac-app.mjs. */
export async function fetchTool(tool, destination, { platform, arch } = {}) {
  const url = urlFor(tool, platform || process.platform, arch || process.arch);
  if (!url) throw new Error(`${tool}: no build for ${platform || process.platform}/${arch || process.arch}`);
  return download(url, destination, tool);
}

async function exists(file) {
  try {
    const info = await stat(file);
    return info.size > 1024;
  } catch {
    return false;
  }
}

async function download(url, destination, label) {
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok || !response.body) {
    throw new Error(`${label}: download failed with HTTP ${response.status}`);
  }
  // Write beside the target and rename at the end, so an interrupted download
  // never leaves a truncated binary that looks installed.
  const partial = `${destination}.download`;
  await mkdir(path.dirname(destination), { recursive: true });
  await pipeline(Readable.fromWeb(response.body), createWriteStream(partial, { mode: 0o755 }));
  await rename(partial, destination);
  if (!isWindows) await chmod(destination, 0o755);
  return (await stat(destination)).size;
}

async function main() {
  const platform = process.platform;
  const arch = process.arch;
  const targetDir = dirFromArgv() || TOOLS_DIR;
  await mkdir(targetDir, { recursive: true });

  console.log(`\n  ${platform}/${arch} → ${targetDir}\n`);

  let problems = 0;
  for (const tool of ['yt-dlp', 'ffmpeg']) {
    const destination = toolPath(tool, targetDir);
    if (await exists(destination)) {
      console.log(`✓ ${tool} already installed`);
      continue;
    }
    const url = urlFor(tool, platform, arch);
    if (!url) {
      console.error(`✗ ${tool}: no build for ${platform}/${arch} — install it with your package manager`);
      problems += 1;
      continue;
    }
    process.stdout.write(`↓ ${tool} from ${url.replace('https://github.com/', '')} … `);
    try {
      const size = await download(url, destination, tool);
      console.log(`${(size / 1024 / 1024).toFixed(1)} MB`);
    } catch (error) {
      console.log('failed');
      console.error(`  ${error.message}`);
      problems += 1;
    }
  }

  if (problems) {
    console.error('\nSome tools are missing; the app will not download anything until they are in place.');
    process.exitCode = 1;
  } else {
    console.log('\nReady. Start the app with: npm run yt\n');
  }
}

// Only run when invoked directly, so the Mac app build can import urlFor and
// fetchTool without downloading anything as a side effect.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((error) => {
    console.error(`setup: ${error.message}`);
    process.exitCode = 1;
  });
}
