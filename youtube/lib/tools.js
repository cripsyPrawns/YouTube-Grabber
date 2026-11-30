import { access, constants } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { executableName, searchDirs } from '../../lib/platform.js';

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));

/** youtube/ — the app folder. */
export const APP_DIR = path.resolve(LIB_DIR, '..');
/** youtube/tools/ — binaries shipped with the app (gitignored; fetched by setup.js). */
export const TOOLS_DIR = path.join(APP_DIR, 'tools');
/** youtube/public/ — the single-page UI. */
export const PUBLIC_DIR = path.join(APP_DIR, 'public');

/** The file name a bundled tool has on this OS: `yt-dlp` everywhere but Windows, where it is `yt-dlp.exe`. */
export function toolPath(name, dir = TOOLS_DIR) {
  return path.join(dir, executableName(name));
}

async function isExecutable(file) {
  try {
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findBinary(name) {
  const bundled = toolPath(name);
  if (await isExecutable(bundled)) return bundled;

  for (const dir of searchDirs()) {
    const candidate = toolPath(name, dir);
    if (await isExecutable(candidate)) return candidate;
  }
  return null;
}

/**
 * Locate yt-dlp and ffmpeg: the bundled copies in youtube/tools first, then PATH
 * and the usual package-manager folders.
 *
 * Both are required — ffmpeg is what stitches YouTube's separate video and audio
 * streams back into one file, and without it "highest quality" is impossible.
 *
 * Inside the Mac .app the project folder is read-only, so the bundle's launcher
 * sets YTGRAB_TOOLS_DIR to a writable copy in Application Support; that is
 * searched first when it is set.
 */
export async function resolveTools() {
  const extraDir = process.env.YTGRAB_TOOLS_DIR;

  const lookup = async (name) => {
    if (extraDir) {
      const candidate = toolPath(name, extraDir);
      if (await isExecutable(candidate)) return candidate;
    }
    return findBinary(name);
  };

  const [ytdlp, ffmpeg] = await Promise.all([lookup('yt-dlp'), lookup('ffmpeg')]);
  return {
    ytdlp,
    ffmpeg,
    ok: Boolean(ytdlp && ffmpeg),
    missing: [!ytdlp && 'yt-dlp', !ffmpeg && 'ffmpeg'].filter(Boolean),
    bundled: ytdlp === toolPath('yt-dlp'),
  };
}
