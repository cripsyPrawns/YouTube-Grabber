import { spawn } from 'node:child_process';
import path from 'node:path';

/** Progress lines are printed with this prefix so they can be told apart from log noise. */
export const PROGRESS_PREFIX = '@@PROG|';

const PROGRESS_TEMPLATE =
  `download:${PROGRESS_PREFIX}` +
  '%(progress.downloaded_bytes)s|%(progress.total_bytes)s|' +
  '%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s|' +
  '%(progress.fragment_index)s|%(progress.fragment_count)s';

/** Flags every yt-dlp call gets: predictable output, no user config, keep the file dates. */
const BASE = ['--ignore-config', '--no-mtime', '--concurrent-fragments', '4'];

/**
 * YouTube's extraction now wants a JavaScript runtime for its challenge solving.
 * Deno is the only one yt-dlp enables by default; we have Node right here.
 */
function baseArgs(jsRuntime) {
  return jsRuntime ? [...BASE, '--js-runtimes', `node:${process.execPath}`] : BASE;
}

/** Prefer AAC in an m4a, which merges into a normal .mp4 that every player opens. */
const AUDIO_ONLY = 'ba[ext=m4a]/ba/b';

function run(ytdlp, args, { onLine, timeoutMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(ytdlp, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill('SIGKILL');
        }, timeoutMs)
      : null;

    const pump = (chunk, into) => {
      const text = into + chunk.toString('utf8');
      const lines = text.split('\n');
      const rest = lines.pop() ?? '';
      for (const line of lines) onLine?.(line);
      return rest;
    };
    let outRest = '';
    let errRest = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      outRest = pump(chunk, outRest);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      errRest = pump(chunk, errRest);
    });
    child.on('error', (error) => {
      if (timer) clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (outRest) onLine?.(outRest);
      if (errRest) onLine?.(errRest);
      if (timedOut) {
        reject(new Error('yt-dlp took too long and was stopped'));
        return;
      }
      resolve({ code, stdout, stderr, child });
    });
  });
}

/** Pull the useful part out of yt-dlp's stderr. */
export function cleanError(stderr) {
  const lines = String(stderr || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  // yt-dlp's macOS/Linux builds are PyInstaller bundles; when the OS refuses
  // to let them run, the only diagnostic is a semaphore message that says
  // nothing to the person reading the page. Say what actually happened.
  const noise = lines.filter((line) => /^\[PYI-|semctl|sync semaphore/i.test(line));
  if (noise.length && lines.every((line) => /^\[PYI-|semctl|sync semaphore|^ERROR:/i.test(line))) {
    return (
      'yt-dlp could not start on this computer. On macOS give your terminal ' +
      '(or this app) permission in System Settings → Privacy & Security → ' +
      'Full Disk Access, then try again.'
    );
  }

  const errors = lines.filter((line) => /^ERROR:/i.test(line)).map((line) => line.replace(/^ERROR:\s*/i, ''));
  if (errors.length) return errors[errors.length - 1];
  const warning = lines.filter((line) => /^WARNING:/i.test(line)).pop();
  if (warning) return warning.replace(/^WARNING:\s*/i, '');
  return lines.length ? lines[lines.length - 1] : '';
}

function codecFamily(vcodec = '') {
  const name = String(vcodec).toLowerCase();
  if (name.startsWith('avc1') || name.startsWith('h264')) return 'H.264';
  if (name.startsWith('vp09') || name.startsWith('vp9')) return 'VP9';
  if (name.startsWith('av01') || name.startsWith('av1')) return 'AV1';
  if (name.startsWith('hev') || name.startsWith('hvc')) return 'HEVC';
  return vcodec || 'unknown';
}

function codecPrefix(codec) {
  if (codec === 'h264') return '[vcodec^=avc1]';
  if (codec === 'vp9') return '[vcodec^=vp9]';
  if (codec === 'av1') return '[vcodec^=av01]';
  return '';
}

/**
 * The yt-dlp format selector for a request.
 * `bv*+ba` is "best video that can be merged + best audio"; the m4a audio is
 * asked for first so the result is a plain .mp4 rather than AV1 + Opus.
 * Each alternative after a `/` is a looser fallback for sites and odd videos.
 */
export function selectorFor({ height, codec } = {}) {
  const limit = height ? `[height<=${height}]` : '';
  const preferred = `bv*${limit}${codecPrefix(codec)}`;
  const anyCodec = `bv*${limit}`;
  const progressive = height ? `b[height<=${height}]` : 'b';
  return [
    `${preferred}+ba[ext=m4a]`,
    `${preferred}+ba`,
    `${anyCodec}+ba[ext=m4a]`,
    `${anyCodec}+ba`,
    progressive,
  ].join('/');
}

function qualityArgs(format) {
  if (format === 'mp3') return ['--audio-quality', '320K'];
  if (format === 'opus' || format === 'vorbis') return ['--audio-quality', '0'];
  return [];
}

/**
 * Thumbnail handling. yt-dlp's conversion throws away the original, so the
 * default is to keep the bytes YouTube served — a WebP at full resolution.
 * PNG is offered because it is lossless too; JPEG is the only lossy choice.
 */
function thumbnailArgs(options, { always = false } = {}) {
  if (!options.thumbnail && !always) return [];
  const format = options.thumbnailFormat;
  if (!format || format === 'original') return ['--write-thumbnail'];
  return ['--write-thumbnail', '--convert-thumbnails', format === 'jpeg' ? 'jpg' : format];
}

/**
 * Turn one request from the UI into the yt-dlp invocations that satisfy it.
 * Each entry is one process run, in order.
 */
export function buildSteps(options, { ffmpeg, outDir, url, jsRuntime = false }) {
  const common = [
    ...baseArgs(jsRuntime),
    '--newline',
    '--ffmpeg-location',
    path.dirname(ffmpeg),
    '--progress-template',
    PROGRESS_TEMPLATE,
    '-o',
    path.join(outDir, '%(title).120B [%(id)s].%(ext)s'),
  ];
  if (!options.playlist) common.push('--no-playlist');
  if (options.cookies && options.cookies !== 'none') {
    common.push('--cookies-from-browser', options.cookies);
  }

  const withThumbnail = thumbnailArgs(options);

  if (options.mode === 'audio') {
    const format = options.audioFormat || 'm4a';
    return [
      {
        label: 'audio',
        args: [...common, ...withThumbnail, '-f', AUDIO_ONLY, '-x', '--audio-format', format, ...qualityArgs(format), url],
      },
    ];
  }

  if (options.mode === 'thumbnail') {
    return [
      {
        label: 'thumbnail',
        args: [...common, '--skip-download', '--ignore-no-formats-error', '-f', 'bv*+ba/b', ...thumbnailArgs(options, { always: true }), url],
      },
    ];
  }

  const steps = [
    {
      label: 'video',
      args: [
        ...common,
        ...withThumbnail,
        '--merge-output-format',
        'mp4',
        '-f',
        selectorFor(options),
        url,
      ],
    },
  ];
  if (options.audioToo) {
    steps.push({
      label: 'audio',
      args: [...common, '-f', AUDIO_ONLY, '-x', '--audio-format', 'mp3', '--audio-quality', '320K', url],
    });
  }
  return steps;
}

function pickThumbnail(info) {
  const thumbs = Array.isArray(info.thumbnails) ? info.thumbnails.filter((t) => t?.url) : [];
  if (thumbs.length) {
    const best = thumbs
      .slice()
      .sort((a, b) => (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0))[0];
    return best.url;
  }
  if (info.thumbnail) return info.thumbnail;
  if (info.id) return `https://i.ytimg.com/vi/${info.id}/hqdefault.jpg`;
  return null;
}

/** yt-dlp hands back "NA" for anything it could not work out. */
function num(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

/** Audio bitrate: some streams only carry tbr, not abr. */
function audioKbps(format) {
  return num(format.abr) || num(format.tbr);
}

/** Trim yt-dlp's huge info dump down to what the UI shows. */
export function normalize(info) {
  const formats = Array.isArray(info.formats) ? info.formats : [];
  const videos = formats.filter((f) => f.vcodec && f.vcodec !== 'none' && num(f.height) > 0);
  const audios = formats.filter(
    (f) => (!f.vcodec || f.vcodec === 'none') && f.acodec && f.acodec !== 'none',
  );

  const byHeight = new Map();
  for (const format of videos) {
    const height = num(format.height);
    const entry = byHeight.get(height) || {
      height,
      fps: 0,
      codecs: new Map(),
      ext: format.ext || 'mp4',
      size: 0,
    };
    entry.fps = Math.max(entry.fps, num(format.fps));
    if (format.vcodec) {
      // Keep the peak bitrate per codec so the UI can say which one carries
      // more data — at 2160p that is often VP9 at twice the AV1 bitrate.
      const family = codecFamily(format.vcodec);
      const bitrate = num(format.vbr) || num(format.tbr);
      if (!entry.codecs.has(family) || entry.codecs.get(family) < bitrate) {
        entry.codecs.set(family, bitrate);
      }
    }
    entry.size = Math.max(entry.size, num(format.filesize) || num(format.filesize_approx));
    byHeight.set(height, entry);
  }

  const bestAudio = audios
    .slice()
    .sort((a, b) => audioKbps(b) - audioKbps(a))[0];

  const heights = [...byHeight.values()]
    .sort((a, b) => b.height - a.height)
    .map((entry) => {
      const labels = { 2160: '4K', 1440: '2K', 1080: 'Full HD', 720: 'HD', 480: 'SD' };
      return {
        height: entry.height,
        label: `${entry.height}p${entry.fps >= 50 ? entry.fps : ''}`,
        note: labels[entry.height] || '',
        fps: entry.fps,
        codecs: [...entry.codecs].map(([name, kbps]) => ({
          name,
          mbps: kbps ? Math.round((kbps / 1000) * 10) / 10 : 0,
        })),
        ext: entry.ext,
        bytes: entry.size ? entry.size + num(bestAudio?.filesize) : 0,
      };
    });

  const audioFormats = [];
  const seenAudio = new Set();
  for (const format of [...audios].sort((a, b) => audioKbps(b) - audioKbps(a))) {
    const key = `${format.ext}-${format.acodec}`;
    if (seenAudio.has(key)) continue;
    seenAudio.add(key);
    audioFormats.push({
      ext: format.ext,
      acodec: format.acodec,
      abr: audioKbps(format),
      bytes: num(format.filesize) || num(format.filesize_approx),
    });
  }

  const isLive = info.is_live || info.live_status === 'is_live';

  return {
    id: info.id,
    title: info.title || 'Untitled',
    uploader: info.uploader || info.channel || info.uploader_id || '',
    duration: info.duration || 0,
    isLive: Boolean(isLive),
    webpageUrl: info.webpage_url || '',
    thumbnail: pickThumbnail(info),
    thumbnails: (Array.isArray(info.thumbnails) ? info.thumbnails : [])
      .map((t) => ({ url: t.url, width: t.width || 0, height: t.height || 0 }))
      .sort((a, b) => b.width * b.height - a.width * a.height)
      .slice(0, 8),
    heights,
    audioFormats,
    maxHeight: heights[0]?.height || 0,
    description: String(info.description || '').slice(0, 600),
  };
}

/** Read a URL's metadata: title, channel, thumbnail and every available quality. */
export async function probe(ytdlp, url, { timeoutMs = 120000, jsRuntime = false } = {}) {
  const { code, stdout, stderr } = await run(
    ytdlp,
    [...baseArgs(jsRuntime), '--no-playlist', '--skip-download', '--no-warnings', '-J', url],
    { timeoutMs },
  );
  if (code !== 0) throw new Error(cleanError(stderr) || `yt-dlp exited with code ${code}`);
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error('Could not read the video info yt-dlp returned');
  }
  return normalize(parsed);
}

export { run as runYtDlp };
