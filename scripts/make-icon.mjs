#!/usr/bin/env node
/**
 * Draws the app icon and packages it as assets/AppIcon.icns and assets/AppIcon.png.
 *
 *   node scripts/make-icon.mjs
 *
 * No dependencies and no image library: the pixels are drawn by hand, written
 * as PNGs with Node's own zlib, and packed into a .icns container directly.
 * (iconutil would do that last step, but it needs a full Xcode install to be
 * reliable, so it is not used.)
 *
 * Edges are anti-aliased by computing the exact distance from each pixel to
 * the shape, and every size is drawn at that size rather than downscaled — a
 * 16px icon drawn at 16px is crisp where a shrunken 1024px one would be mush.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ASSETS = path.join(ROOT, 'assets');
const MASTER = 1024;

/** A red-to-orange squircle with a white play triangle — the same mark as the page's favicon. */
function draw(size) {
  const pixels = Buffer.alloc(size * size * 4);
  const scale = size / MASTER;

  // Geometry in master coordinates, scaled down for small sizes.
  const half = (MASTER / 2 - 60) * scale;
  const radius = 212 * scale;
  const center = size / 2;
  const glyph = [
    [398, 300],
    [742, 512],
    [398, 724],
  ].map(([x, y]) => [x * scale, y * scale]);

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const px = x + 0.5;
      const py = y + 0.5;

      // Signed distance to the rounded square, negative inside.
      const dx = Math.abs(px - center) - (half - radius);
      const dy = Math.abs(py - center) - (half - radius);
      const outside = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
      const inside = Math.min(Math.max(dx, dy), 0);
      const square = clamp(0.5 - (outside + inside - radius), 0, 1);
      if (square <= 0) continue;

      // Vertical gradient: accent red at the top easing to warm orange.
      const t = clamp((py - 40 * scale) / (size - 120 * scale), 0, 1);
      let r = 255 - 2 * t;
      let g = 77 + 84 * t;
      let b = 61 - 6 * t;

      const mark = polygonCoverage(glyph, px, py);
      if (mark > 0) {
        r = r * (1 - mark) + 255 * mark;
        g = g * (1 - mark) + 255 * mark;
        b = b * (1 - mark) + 255 * mark;
      }

      const index = (y * size + x) * 4;
      pixels[index] = Math.round(r);
      pixels[index + 1] = Math.round(g);
      pixels[index + 2] = Math.round(b);
      pixels[index + 3] = Math.round(square * 255);
    }
  }
  return pixels;
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

/** Anti-aliased coverage of a point by a convex polygon (positive = inside). */
function polygonCoverage(vertices, px, py) {
  let worst = -Infinity;
  for (let i = 0; i < vertices.length; i += 1) {
    const [ax, ay] = vertices[i];
    const [bx, by] = vertices[(i + 1) % vertices.length];
    const ex = bx - ax;
    const ey = by - ay;
    const length = Math.hypot(ex, ey) || 1;
    // Outward normal for a clockwise winding in screen coordinates.
    const nx = ey / length;
    const ny = -ex / length;
    worst = Math.max(worst, (px - ax) * nx + (py - ay) * ny);
  }
  return clamp(0.5 - worst, 0, 1);
}

/** Minimal PNG encoder: 8-bit RGBA, no filtering, one IDAT. */
function encodePng(size) {
  const pixels = draw(size);
  const stride = size * 4;
  const rows = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y += 1) {
    rows[y * (stride + 1)] = 0; // filter: none
    pixels.copy(rows, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // colour type: RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([length, body, crc]);
}

let crcTable = null;
function crc32(buffer) {
  if (!crcTable) {
    crcTable = new Int32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c;
    }
  }
  let crc = -1;
  for (const byte of buffer) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return crc ^ -1;
}

/**
 * A .icns is a header, a total length, then typed chunks. Modern macOS accepts
 * PNG data in each chunk, which is exactly what the entries below carry.
 * Types: icp4 16, icp5 32, icp6 64, ic07 128, ic08 256, ic09 512, ic10 1024.
 */
const ICNS_TYPES = [
  ['icp4', 16],
  ['icp5', 32],
  ['icp6', 64],
  ['ic07', 128],
  ['ic08', 256],
  ['ic09', 512],
  ['ic10', 1024],
];

function encodeIcns() {
  const chunks = ICNS_TYPES.map(([type, size]) => {
    const png = encodePng(size);
    const head = Buffer.alloc(8);
    head.write(type, 0, 4, 'ascii');
    head.writeUInt32BE(png.length + 8, 4);
    return Buffer.concat([head, png]);
  });

  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(8);
  header.write('icns', 0, 4, 'ascii');
  header.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([header, body]);
}

async function main() {
  await mkdir(ASSETS, { recursive: true });

  const png = encodePng(MASTER);
  const pngPath = path.join(ASSETS, 'AppIcon.png');
  await writeFile(pngPath, png);
  console.log(`wrote ${path.relative(ROOT, pngPath)} (${MASTER}×${MASTER}, ${(png.length / 1024).toFixed(0)} KB)`);

  const icns = encodeIcns();
  const icnsPath = path.join(ASSETS, 'AppIcon.icns');
  await writeFile(icnsPath, icns);
  console.log(`wrote ${path.relative(ROOT, icnsPath)} (${ICNS_TYPES.length} sizes, ${(icns.length / 1024).toFixed(0)} KB)`);
}

main().catch((error) => {
  console.error(`make-icon: ${error.message}`);
  process.exitCode = 1;
});
