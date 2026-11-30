import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildArgs,
  buildChain,
  clampToPlan,
  normalizeSettings,
  parseProbe,
  targetSize,
} from '../lib/pipeline.js';

const INFO = { width: 480, height: 270, fps: 24, duration: 8, hasAudio: true };

test('normalizeSettings clamps what the sliders can send', () => {
  const settings = normalizeSettings({ upscale: 99, fps: -5, denoise: 12, quality: 'nonsense' });
  assert.equal(settings.upscale, 4);
  assert.equal(settings.fps, 0);
  assert.equal(settings.denoise, 3);
  assert.equal(settings.quality, 'high');
});

test('clampToPlan lowers what a free account cannot have, and says so', () => {
  const free = { id: 'free', name: 'Free', maxUpscale: 2, maxHeight: 1080, interpolators: ['blend', 'dup'] };
  const { settings, notes } = clampToPlan({ upscale: 4, interp: 'mci', quality: 'max', fps: 60 }, free);
  assert.equal(settings.upscale, 2);
  assert.equal(settings.interp, 'blend');
  assert.equal(settings.quality, 'high');
  assert.equal(notes.length, 3);
});

test('targetSize keeps both sides even and never exceeds the height cap', () => {
  const doubled = targetSize({ width: 321, height: 181 }, 2, 2160);
  assert.equal(doubled.width % 2, 0);
  assert.equal(doubled.height % 2, 0);

  const capped = targetSize({ width: 1920, height: 1080 }, 4, 2160);
  assert.equal(capped.height, 2160);
  assert.equal(capped.width, 3840, '4K stays 16:9 when the height is capped');
  assert.equal(capped.width % 2, 0);
});

test('buildChain scales, sharpens and interpolates in that order', () => {
  const settings = normalizeSettings({ upscale: 2, fps: 60, interp: 'mci', denoise: 1, sharpen: 2 });
  const built = buildChain(settings, INFO);
  const chain = built.chain;
  assert.match(chain, /scale=960:540:flags=lanczos/);
  assert.match(chain, /minterpolate=fps=60:mi_mode=mci/);
  assert.match(chain, /format=yuv420p$/);
  assert.ok(chain.indexOf('hqdn3d') < chain.indexOf('scale='), 'denoise runs before scaling');
  assert.ok(chain.indexOf('unsharp') > chain.indexOf('scale='), 'sharpening runs after scaling');
  assert.equal(built.boosted, true);
  assert.equal(built.fps, 60);
});

test('no interpolation when the target is not above the source', () => {
  const settings = normalizeSettings({ upscale: 1, fps: 24, interp: 'mci' });
  const built = buildChain(settings, INFO);
  assert.equal(built.boosted, false);
  assert.doesNotMatch(built.chain, /minterpolate/);
  assert.equal(built.fps, 24);
});

test('buildArgs maps the filtered video and drops audio when asked', () => {
  const settings = { ...normalizeSettings({ upscale: 2, fps: 60 }), audio: false, limitSeconds: 12 };
  const { args, estimated } = buildArgs({
    input: 'in.mp4',
    output: 'out.mp4',
    info: INFO,
    settings,
  });
  assert.ok(args.includes('-filter_complex'));
  assert.ok(args.includes('-an'));
  assert.ok(!args.includes('-c:a'));
  assert.deepEqual(args.slice(-4, -1), ['yuv420p', '-movflags', '+faststart']);
  assert.equal(args.at(-1), 'out.mp4');
  assert.ok(args.includes('12'), 'a preview render is limited in length');
  assert.ok(estimated > 0);
});

test('buildArgs keeps audio when the source has it', () => {
  const settings = normalizeSettings({ upscale: 1, fps: 0, audio: true });
  const { args } = buildArgs({ input: 'in.mp4', output: 'out.mp4', info: INFO, settings });
  assert.ok(args.includes('-c:a'));
  assert.ok(args.includes('aac'));
});

test('parseProbe reads what ffmpeg prints', () => {
  const stderr = `
Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'clip.mp4':
  Duration: 00:00:08.00, start: 0.000000, bitrate: 231 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 480x270 [SAR 1:1 DAR 16:9], 225 kb/s, 24 fps, 24 tbr, 12288 tbn (default)
  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 48000 Hz, stereo, fltp, 128 kb/s (default)
`.trim();
  const info = parseProbe(stderr);
  assert.equal(info.width, 480);
  assert.equal(info.height, 270);
  assert.equal(info.fps, 24);
  assert.equal(info.duration, 8);
  assert.equal(info.hasAudio, true);
  assert.equal(info.codec, 'h264');
});

test('parseProbe flips a sideways phone clip', () => {
  const stderr = `
  Duration: 00:00:02.00, start: 0.000000, bitrate: 5000 kb/s
  Stream #0:0(und): Video: h264 (High), yuv420p(progressive), 1920x1080, 30 fps, 30 tbr
    Metadata:
      rotate          : 90
`.trim();
  const info = parseProbe(stderr);
  assert.equal(info.width, 1080);
  assert.equal(info.height, 1920);
});

test('parseProbe returns null for something that is not a video', () => {
  assert.equal(parseProbe('clip.mp4: Invalid data found when processing input'), null);
});
