/**
 * The handful of things that differ between macOS, Windows and Linux.
 *
 * Everything that launches a child process to open a window, a browser or a
 * file manager goes through here, so no other file has to test
 * process.platform for it.
 */
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

export const isWindows = process.platform === 'win32';
export const isMac = process.platform === 'darwin';
export const isLinux = process.platform === 'linux';

/** A tool's file name on disk: `yt-dlp` on macOS and Linux, `yt-dlp.exe` on Windows. */
export function executableName(name) {
  if (!isWindows) return name;
  return /\.(exe|cmd|bat)$/i.test(name) ? name : `${name}.exe`;
}

/** Where a tool may be even when it is not on PATH: package managers' bin folders. */
export function extraBinDirs() {
  const home = os.homedir();
  if (isWindows) {
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    return [
      path.join(local, 'Microsoft', 'WinGet', 'Links'),
      path.join(local, 'Programs'),
      path.join(home, 'scoop', 'shims'),
      path.join(programFiles, 'ffmpeg', 'bin'),
      'C:\\ProgramData\\chocolatey\\bin',
    ];
  }
  if (isMac) return ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
  return ['/usr/local/bin', '/usr/bin', '/bin', '/snap/bin', path.join(home, '.local', 'bin')];
}

/** Everywhere to look for a tool: PATH first, then the package-manager folders. */
export function searchDirs(extra = []) {
  const fromPath = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  return [...new Set([...extra, ...fromPath, ...extraBinDirs()])];
}

/** Open a URL in the user's default browser. Never throws — it is a nicety, not a requirement. */
export function openUrl(url) {
  // `start` is a cmd builtin, and the empty first argument is its window title,
  // which is what stops it from treating a quoted URL as the title.
  const command = isWindows ? 'cmd' : isMac ? 'open' : 'xdg-open';
  const args = isWindows ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    // A missing or blocked browser emits 'error' asynchronously, and an unhandled
    // one of those takes the whole server down.
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Show a file in Finder (macOS), Explorer (Windows) or the desktop's file
 * manager (Linux).
 *
 * Resolves to whether the file manager could actually be launched: a server
 * running in a sandbox, over ssh, or on a machine with no desktop cannot open
 * one, and the caller has to hand the file over some other way instead of
 * pretending it worked.
 */
export async function revealInFileManager(target) {
  const command = isWindows ? 'explorer' : isMac ? 'open' : 'xdg-open';
  const args = isWindows
    ? [`/select,${target}`] // explorer wants no space after the comma
    : isMac
      ? ['-R', target]
      : [path.dirname(target)];

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { detached: true, stdio: 'ignore' });
    } catch {
      resolve(false);
      return;
    }
    // 'spawn' means the command really started; 'error' means it does not exist
    // or was refused. Neither arriving means it is hung, so give up on it.
    const timer = setTimeout(() => resolve(false), 2000);
    timer.unref?.();
    child.once('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.once('spawn', () => {
      clearTimeout(timer);
      child.unref();
      resolve(true);
    });
  });
}

/** What the button that reveals a file should say. */
export function revealLabel() {
  if (isWindows) return 'Show in Explorer';
  if (isMac) return 'Show in Finder';
  return 'Show in folder';
}
