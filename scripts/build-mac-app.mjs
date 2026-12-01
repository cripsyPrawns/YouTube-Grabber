#!/usr/bin/env node
/**
 * Builds self-contained macOS app bundles for YouTube Grabber.
 *
 *   node scripts/build-mac-app.mjs                       # both chips
 *   node scripts/build-mac-app.mjs --arch arm64            # Apple Silicon only
 *   node scripts/build-mac-app.mjs --arch x64 --version v22.23.5
 *
 * Output (in dist/):
 *   YouTube Grabber.app                       the bundle for this machine's chip
 *   YouTube-Grabber-macOS-arm64.zip           Apple Silicon
 *   YouTube-Grabber-macOS-x64.zip             Intel
 *
 * This runs on macOS AND Linux, so the Releases workflow does not depend on
 * GitHub's scarce macOS runners: every file in a .app is just a directory, a
 * plist, a shell script and Mach-O binaries, and Node can write all of those
 * from an Ubuntu runner. Each bundle carries Node, yt-dlp and ffmpeg for one
 * architecture, so a user picks the one for their Mac — no lipo needed, which
 * only exists on macOS.
 *
 * The bundle is ad-hoc signed on macOS and not notarized anywhere: it runs on
 * the machine that built it, and on any other Mac it needs one right-click ->
 * Open, or   xattr -dr com.apple.quarantine "/Applications/YouTube Grabber.app"
 */
import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { access, chmod, cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { fetchTool } from '../youtube/setup.js';

const exec = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const CACHE = path.join(ROOT, '.cache');
const NAME = 'YouTube Grabber';

/** The Node.js version bundled into the app. Pinned so builds are reproducible. */
const DEFAULT_NODE_VERSION = 'v22.23.5';

/** Everything the running app needs, and nothing else. */
const APP_ITEMS = ['package.json', 'lib', 'youtube', 'bin', 'src', 'enhance', 'scripts', 'README.md'];

function arg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const HOST_ARCH = process.arch === 'arm64' ? 'arm64' : 'x64';
const ARCHS = (arg('--arch') || 'arm64,x64')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean)
  .map((value) => (value === 'arm64' ? 'arm64' : 'x64'));
const NODE_VERSION = arg('--version', DEFAULT_NODE_VERSION);

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function download(url, destination) {
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok || !response.body) {
    throw new Error(`${url.replace('https://', '')}: HTTP ${response.status}`);
  }
  const partial = `${destination}.part`;
  await mkdir(path.dirname(destination), { recursive: true });
  await pipeline(Readable.fromWeb(response.body), createWriteStream(partial));
  await rm(destination, { force: true });
  await cp(partial, destination);
  await rm(partial, { force: true });
  return (await stat(destination)).size;
}

/** A Node.js build for one chip, cached between builds. */
async function nodeFor(arch) {
  const cached = path.join(CACHE, 'node', `${NODE_VERSION}-${arch}`, 'node');
  if (await exists(cached)) return cached;

  const folder = `node-${NODE_VERSION}-darwin-${arch}`;
  const url = `https://nodejs.org/dist/${NODE_VERSION}/${folder}.tar.gz`;
  const tarball = path.join(CACHE, `${folder}.tar.gz`);
  if (!(await exists(tarball))) {
    process.stdout.write(`↓ node ${NODE_VERSION} (${arch}) … `);
    const size = await download(url, tarball);
    console.log(`${(size / 1048576).toFixed(1)} MB`);
  } else {
    console.log(`node ${NODE_VERSION} (${arch}): cached`);
  }

  await mkdir(path.dirname(cached), { recursive: true });
  // `tar` is on every macOS and Linux machine, and the tarball holds one file.
  await exec('tar', ['-xzf', tarball, '-C', path.dirname(cached), '--strip-components', '2', `${folder}/bin/node`]);
  await chmod(cached, 0o755);
  return cached;
}

/** A tool for one chip, cached between builds. */
async function toolFor(tool, arch) {
  const cached = path.join(CACHE, 'tools', `${tool}-${arch}`);
  if (await exists(cached)) return cached;
  await mkdir(path.dirname(cached), { recursive: true });
  process.stdout.write(`↓ ${tool} (${arch}) … `);
  const fetchArch = tool === 'yt-dlp' ? 'x64' : arch; // yt-dlp_macos is already universal
  const size = await fetchTool(tool, cached, { platform: 'darwin', arch: fetchArch });
  await chmod(cached, 0o755);
  console.log(`${(size / 1048576).toFixed(1)} MB`);
  return cached;
}

const INFO_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>${NAME}</string>
  <key>CFBundleDisplayName</key><string>${NAME}</string>
  <key>CFBundleIdentifier</key><string>app.youtubegrabber.local</string>
  <key>CFBundleExecutable</key><string>${NAME}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>VERSION</string>
  <key>CFBundleVersion</key><string>VERSION</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>LSUIElement</key><false/>
</dict>
</plist>
`;

/** The bundle's executable: run by Finder, it starts the server and the page. */
const LAUNCHER = `#!/bin/sh
# Started by Finder. Everything the app needs is inside Contents/Resources.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
RES="$HERE/../Resources"
SUPPORT="$HOME/Library/Application Support/YouTube Grabber"
TOOLS="$SUPPORT/tools"

mkdir -p "$SUPPORT" "$TOOLS" "$HOME/Downloads/YouTube"

# The bundle is read-only, so yt-dlp and ffmpeg are copied out once and updated
# whenever a new build ships a newer copy.
for tool in yt-dlp ffmpeg; do
  bundled="$RES/tools/$tool"
  installed="$TOOLS/$tool"
  if [ ! -x "$installed" ] || [ "$bundled" -nt "$installed" ]; then
    cp "$bundled" "$installed"
    chmod +x "$installed"
  fi
done

# The app also likes to remember settings next to itself; inside a bundle it
# cannot, so they live in Application Support.
export YTGRAB_TOOLS_DIR="$TOOLS"
export YTGRAB_CONFIG="$SUPPORT/config.json"
export YTDL_DIR="$HOME/Downloads/YouTube"

cd "$RES/app"
exec "$RES/node/node" youtube/server.js "$@"
`;

async function buildApp(arch, version) {
  const app = path.join(DIST, `${NAME}.app`);
  const resources = path.join(app, 'Contents', 'Resources');
  const executable = path.join(app, 'Contents', 'MacOS', NAME);

  console.log(`\n==> ${NAME} · ${arch} · v${version}`);
  await rm(app, { recursive: true, force: true });
  await mkdir(path.join(app, 'Contents', 'MacOS'), { recursive: true });
  await mkdir(path.join(resources, 'app'), { recursive: true });
  await mkdir(path.join(resources, 'node'), { recursive: true });
  await mkdir(path.join(resources, 'tools'), { recursive: true });

  for (const item of APP_ITEMS) {
    const from = path.join(ROOT, item);
    if (!(await exists(from))) continue;
    await cp(from, path.join(resources, 'app', item), { recursive: true });
  }
  // The tools the app ships with replace youtube/tools, so drop the copy; the
  // other two are things this machine made for itself, not part of the app.
  await rm(path.join(resources, 'app', 'youtube', 'tools'), { recursive: true, force: true });
  await rm(path.join(resources, 'app', 'youtube', 'config.json'), { force: true });
  await rm(path.join(resources, 'app', 'enhance', 'data'), { recursive: true, force: true });
  await chmod(path.join(resources, 'app', 'bin', 'idlecache.js'), 0o755).catch(() => {});

  await cp(await nodeFor(arch), path.join(resources, 'node', 'node'));
  await chmod(path.join(resources, 'node', 'node'), 0o755);

  for (const tool of ['yt-dlp', 'ffmpeg']) {
    await cp(await toolFor(tool, arch), path.join(resources, 'tools', tool));
    await chmod(path.join(resources, 'tools', tool), 0o755);
  }

  await writeFile(path.join(app, 'Contents', 'Info.plist'), INFO_PLIST.replaceAll('VERSION', version));
  await writeFile(executable, LAUNCHER);
  await chmod(executable, 0o755);

  const icon = path.join(ROOT, 'assets', 'AppIcon.icns');
  if (await exists(icon)) {
    await cp(icon, path.join(resources, 'AppIcon.icns'));
    console.log('   icon: assets/AppIcon.icns');
  } else {
    console.log('   icon: none (run node scripts/make-icon.mjs first)');
  }

  if (process.platform === 'darwin') {
    try {
      await exec('codesign', ['--force', '--deep', '--sign', '-', app]);
      console.log('   signed ad-hoc (not notarized)');
    } catch {
      console.log('   ad-hoc signing skipped');
    }
  }

  return app;
}

/** `zip -y` keeps the executable bits; ditto keeps the bundle's extended bits. */
async function zipApp(app, file) {
  await rm(file, { force: true });
  if (process.platform === 'darwin') {
    await exec('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, file]);
  } else {
    await exec('zip', ['-r', '-y', '-q', file, path.basename(app)], { cwd: path.dirname(app) });
  }
  return (await stat(file)).size;
}

async function main() {
  if (!(await exists(path.join(ROOT, 'assets', 'AppIcon.icns')))) {
    console.log('drawing the icon first');
    await exec(process.execPath, [path.join(ROOT, 'scripts', 'make-icon.mjs')], { cwd: ROOT });
  }

  const version = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8')).version || '1.0.0';
  await mkdir(DIST, { recursive: true });

  const built = {};
  for (const arch of ARCHS) {
    const app = await buildApp(arch, version);
    const zip = path.join(DIST, `YouTube-Grabber-macOS-${arch}.zip`);
    const size = await zipApp(app, zip);
    built[arch] = { app, zip, size };
    console.log(`   ${path.basename(zip)}  (${(size / 1048576).toFixed(0)} MB)`);
  }

  // Leave the bundle for THIS machine's chip in dist/, ready to open.
  for (const arch of [HOST_ARCH, ...ARCHS]) {
    const entry = built[arch];
    if (!entry) continue;
    const keep = path.join(DIST, `${NAME}.app`);
    if (keep !== entry.app) {
      await rm(keep, { recursive: true, force: true });
      await cp(entry.app, keep, { recursive: true });
    }
    console.log(`\nReady for this Mac (${HOST_ARCH}): ${keep}`);
    break;
  }
  console.log(`Open it with:  open "${path.join(DIST, `${NAME}.app`)}"`);
}

main().catch((error) => {
  console.error(`build-mac-app: ${error.message}`);
  process.exitCode = 1;
});
