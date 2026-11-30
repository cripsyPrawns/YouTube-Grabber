/**
 * The enhancement itself, as one ffmpeg filter chain.
 *
 * Order matters and is chosen for quality first:
 *
 *   denoise  → at source resolution, where it is cheap and removes the noise
 *              that upscalers otherwise turn into big blurry blobs
 *   scale    → Lanczos, the sharpest resampler ffmpeg has
 *   sharpen  → after scaling, where the new edges actually exist
 *   interp   → last, because motion estimation is the expensive part and it
 *              wants clean, sharp input
 *
 * Every model-free step above is deterministic DSP. There is no neural network
 * involved, which is why this runs on the CPU in reasonable time and why its
 * output can be reasoned about rather than guessed at.
 */

export const QUALITIES = ['draft', 'high', 'max'];
export const INTERPOLATORS = ['mci', 'blend', 'dup'];

const X264_PRESET = { draft: 'veryfast', high: 'medium', max: 'slow' };
const X264_CRF = { draft: 23, high: 18, max: 14 };

/** Index = strength 0–3. Empty string means "off". */
const DENOISE = [
  '',
  'hqdn3d=1.5:1.5:6:6',
  'hqdn3d=3:3:9:9',
  'nlmeans=s=4:p=7:r=15',
];

const SHARPEN = [
  '',
  'unsharp=5:5:0.55:5:5:0',
  'unsharp=5:5:0.95:5:5:0,cas=0.35',
  'unsharp=7:7:1.35:5:5:0,cas=0.55',
];

const MI_MODE = { mci: 'mci', blend: 'blend', dup: 'dup' };

export const DEFAULT_SETTINGS = {
  upscale: 2,
  fps: 60,
  interp: 'mci',
  denoise: 1,
  sharpen: 1,
  quality: 'high',
  limitSeconds: 0,
  audio: true,
};

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const toInt = (value, fallback, min, max) => {
  const number = Number(value);
  return Number.isFinite(number) ? clamp(Math.round(number), min, max) : fallback;
};

export function normalizeSettings(input = {}) {
  return {
    upscale: toInt(input.upscale, DEFAULT_SETTINGS.upscale, 1, 4),
    fps: toInt(input.fps, DEFAULT_SETTINGS.fps, 0, 120),
    interp: INTERPOLATORS.includes(input.interp) ? input.interp : DEFAULT_SETTINGS.interp,
    denoise: toInt(input.denoise, DEFAULT_SETTINGS.denoise, 0, 3),
    sharpen: toInt(input.sharpen, DEFAULT_SETTINGS.sharpen, 0, 3),
    quality: QUALITIES.includes(input.quality) ? input.quality : DEFAULT_SETTINGS.quality,
    limitSeconds: clamp(Math.round(Number(input.limitSeconds) || 0), 0, 86_400),
    audio: input.audio !== false,
  };
}

/**
 * Cut the requested settings down to what a plan allows. Everything the user
 * cannot have is lowered rather than refused, so a render never fails because
 * of a paywall — it just does less.
 */
export function clampToPlan(settings, plan) {
  const next = { ...normalizeSettings(settings) };
  const notes = [];
  if (next.upscale > plan.maxUpscale) {
    notes.push(`Upscale capped at ${plan.maxUpscale}x on the ${plan.name} plan`);
    next.upscale = plan.maxUpscale;
  }
  const allowed = plan.interpolators;
  if (next.fps > 0 && !allowed.includes(next.interp)) {
    notes.push(`${next.interp} interpolation is not on the ${plan.name} plan — using blend`);
    next.interp = allowed[0];
  }
  if (next.quality === 'max' && plan.id === 'free') {
    notes.push(`Maximum quality is not on the ${plan.name} plan — using high`);
    next.quality = 'high';
  }
  return { settings: next, notes };
}

/** Output width/height in pixels, even numbers, never taller than maxHeight. */
export function targetSize(info, upscale, maxHeight = 2160) {
  const width = Number(info?.width) || 1920;
  const height = Number(info?.height) || 1080;
  let outHeight = height * upscale;
  let outWidth = width * upscale;
  if (outHeight > maxHeight) {
    const shrink = maxHeight / outHeight;
    outHeight = height * upscale * shrink;
    outWidth = width * upscale * shrink;
  }
  const even = (value) => Math.max(2, Math.round(value / 2) * 2);
  return { width: even(outWidth), height: even(outHeight) };
}

/** The filter chain, as ffmpeg syntax, without the [0:v] / [v] labels. */
export function buildChain(settings, info, { maxHeight = 2160 } = {}) {
  const sourceFps = Number(info?.fps) || 30;
  const duration = Number(info?.duration) || 0;
  const steps = [];

  if (DENOISE[settings.denoise]) steps.push(DENOISE[settings.denoise]);

  const size = targetSize(info, settings.upscale, maxHeight);
  if (size.width !== Number(info?.width) || size.height !== Number(info?.height)) {
    steps.push(`scale=${size.width}:${size.height}:flags=lanczos`);
  }

  if (SHARPEN[settings.sharpen]) steps.push(SHARPEN[settings.sharpen]);

  const boosting = settings.fps > 0 && settings.fps > sourceFps + 0.5;
  if (boosting) {
    steps.push(
      `minterpolate=fps=${settings.fps}:mi_mode=${MI_MODE[settings.interp]}` +
        (settings.interp === 'mci' ? ':mc_mode=aobmc:vsbmc=1:scd=fdiff' : ''),
    );
  }

  // Browsers will not decode anything but yuv420p; and square pixels matter
  // when the two videos are shown at the same size.
  steps.push('setsar=1', 'format=yuv420p');

  const outFps = boosting ? settings.fps : Math.round(sourceFps * 100) / 100;
  const seconds = settings.limitSeconds > 0 && duration > 0
    ? Math.min(settings.limitSeconds, duration)
    : duration;

  return {
    chain: steps.join(','),
    size,
    fps: outFps,
    seconds,
    frames: Math.max(0, Math.round(seconds * outFps)),
    boosted: boosting,
  };
}

/**
 * Rough render time. Calibrated against a measured run of the same chain
 * (≈200 ms per megapixel per frame with motion estimation on an M-series CPU),
 * then adjusted by the knobs that actually move it. Shown with a "~" because a
 * guess dressed up as a number is worse than an honest guess.
 */
export function estimateSeconds(built, settings) {
  const megapixels = (built.size.width * built.size.height) / 1e6;
  // Measured on a 10-core Mac at 640×360 and 1920×1080 with this exact chain,
  // so the "≈" in the interface is off by tens of percent, not by twenty times.
  let perFrame = 0.4 + megapixels * 3;
  if (built.boosted) {
    perFrame += megapixels * (settings.interp === 'mci' ? 90 : settings.interp === 'blend' ? 1.5 : 0);
  }
  if (settings.denoise >= 3) perFrame += megapixels * 100;
  const presetFactor = { draft: 0.85, high: 1.05, max: 1.6 }[settings.quality] || 1;
  return Math.max(1, Math.round((built.frames * perFrame * presetFactor) / 1000));
}

/** Everything ffmpeg needs, in order, plus what to tell the user. */
export function buildArgs({ input, output, info, settings, maxHeight = 2160 }) {
  const built = buildChain(settings, info, { maxHeight });
  const args = ['-hide_banner', '-nostats', '-progress', 'pipe:1', '-y', '-i', input];

  if (settings.limitSeconds > 0) args.push('-t', String(settings.limitSeconds));

  args.push('-filter_complex', `[0:v]${built.chain}[v]`, '-map', '[v]');

  if (settings.audio && info?.hasAudio) {
    args.push('-map', '0:a?', '-c:a', 'aac', '-b:a', '192k');
  } else {
    args.push('-an');
  }

  args.push(
    '-c:v', 'libx264',
    '-crf', String(X264_CRF[settings.quality]),
    '-preset', X264_PRESET[settings.quality],
    '-profile:v', 'high',
    '-pix_fmt', 'yuv420p',
    // +faststart puts the index first, so the browser can scrub the render
    // without downloading all of it first.
    '-movflags', '+faststart',
    output,
  );

  return { args, built, estimated: estimateSeconds(built, settings) };
}

/** A one-line description of the settings, for the job list. */
export function describe(settings, built) {
  const parts = [];
  if (settings.upscale > 1) parts.push(`${settings.upscale}x to ${built.size.width}×${built.size.height}`);
  else parts.push(`${built.size.width}×${built.size.height}`);
  if (built.boosted) parts.push(`${built.fps} fps (${settings.interp})`);
  if (settings.denoise) parts.push(`denoise ${settings.denoise}`);
  if (settings.sharpen) parts.push(`sharpen ${settings.sharpen}`);
  parts.push(settings.quality);
  return parts.join(' · ');
}

/**
 * Read what `ffmpeg -i` prints on stderr. There is no ffprobe next to the
 * bundled ffmpeg, and this is all the information the pipeline needs.
 */
export function parseProbe(text) {
  const source = String(text || '');
  const duration = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(source);
  const video = /Stream #\d+:\d+.*?Video:\s*([\w-]+).*?,\s*(\d{2,5})x(\d{2,5})/.exec(source);
  const fps = /,\s*(\d+(?:\.\d+)?)\s*fps/.exec(source);
  const audio = /Stream #\d+:\d+.*?Audio:\s*([\w-]+)/.exec(source);

  if (!video) return null;

  const rotation = /rotate\s*:\s*(\d+)/.exec(source) || /rotation of (-?\d+(?:\.\d+)?) degrees/.exec(source);
  const degrees = rotation ? Math.abs(Number(rotation[1])) % 180 : 0;
  // ffmpeg applies the rotation before the filters see a frame, so a phone clip
  // recorded sideways really is portrait by the time it is scaled.
  const swap = degrees === 90;

  return {
    width: swap ? Number(video[3]) : Number(video[2]),
    height: swap ? Number(video[2]) : Number(video[3]),
    codec: video[1],
    fps: fps ? Number(fps[1]) : 30,
    duration: duration
      ? Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3])
      : 0,
    hasAudio: Boolean(audio),
    audioCodec: audio ? audio[1] : '',
    rotation: degrees,
  };
}
