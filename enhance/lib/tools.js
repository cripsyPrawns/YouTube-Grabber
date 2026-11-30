import { access, constants } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { executableName, searchDirs } from '../../lib/platform.js';

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));

/** enhance/ — the app folder. */
export const APP_DIR = path.resolve(LIB_DIR, '..');
/** enhance/public/ — the single-page UI. */
export const PUBLIC_DIR = path.join(APP_DIR, 'public');
/** enhance/data/ — uploads, renders, accounts. Gitignored. */
export const DATA_DIR = path.resolve(process.env.ENHANCE_DATA || path.join(APP_DIR, 'data'));
export const MEDIA_DIR = path.join(DATA_DIR, 'media');
export const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');
export const LIBRARY_FILE = path.join(DATA_DIR, 'library.json');
export const SECRET_FILE = path.join(DATA_DIR, 'secret');

/** Where a usable ffmpeg may live, in order of preference. */
const TOOL_DIRS = [
  path.join(APP_DIR, 'tools'),
  // The YouTube Grabber already ships a full ffmpeg build; reuse it.
  path.resolve(APP_DIR, '..', 'youtube', 'tools'),
  // The Mac .app keeps its writable copy of the binaries here.
  process.env.YTGRAB_TOOLS_DIR || '',
];

async function isExecutable(file) {
  try {
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findBinary(name) {
  const dirs = [...TOOL_DIRS, ...searchDirs()];
  for (const dir of new Set(dirs)) {
    if (!dir) continue;
    const candidate = path.join(dir, executableName(name));
    if (await isExecutable(candidate)) return candidate;
  }
  return null;
}

/**
 * ffmpeg is the whole engine: scaling, denoising, sharpening, motion
 * interpolation and the H.264 encode all happen in one process.
 */
export async function resolveTools() {
  const ffmpeg = await findBinary('ffmpeg');
  return {
    ffmpeg,
    ok: Boolean(ffmpeg),
    missing: ffmpeg ? [] : ['ffmpeg'],
  };
}
