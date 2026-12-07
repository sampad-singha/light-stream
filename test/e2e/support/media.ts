import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { buildZip } from '../../support/zip-builder.js';

/**
 * Short generated sample media (ADR 027 §1): made with FFmpeg's test sources and sharp, cached
 * per run under node_modules/.cache, so the suite needs no fixtures in git and stays fast.
 */
const CACHE = resolve('node_modules/.cache/e2e-media');
const FFMPEG = process.env.FFMPEG_PATH ?? 'ffmpeg';

export interface VideoOptions {
  seconds: number;
  size?: string;
  rate?: number;
  /** Video bitrate: raise it for a file above the multipart threshold. */
  bitrate?: string;
}

/** An H.264/AAC MP4 of FFmpeg's moving test pattern and a tone. */
export function video({
  seconds,
  size = '640x360',
  rate = 25,
  bitrate = '1M',
}: VideoOptions): Buffer {
  const file = join(CACHE, `video-${seconds}s-${size}-${rate}-${bitrate}.mp4`);
  if (!existsSync(file)) {
    mkdirSync(CACHE, { recursive: true });
    execFileSync(FFMPEG, [
      '-v',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      `testsrc2=size=${size}:rate=${rate}:duration=${seconds}`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:duration=${seconds}`,
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-b:v',
      bitrate,
      '-maxrate',
      bitrate,
      '-bufsize',
      bitrate,
      '-c:a',
      'aac',
      '-shortest',
      '-movflags',
      '+faststart',
      file,
    ]);
  }
  return readFileSync(file);
}

/** A minimal valid PDF (the document pipeline reads the bytes, not the name). */
export const PDF = Buffer.from(
  '%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n',
);

/** A PNG with some structure, so its variants are real images. */
export async function png(width = 1600, height = 900): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 30, g: 120, b: 200 },
    },
  })
    .composite([
      {
        input: Buffer.from(
          `<svg width="${width}" height="${height}"><circle cx="${width / 2}" cy="${height / 2}" r="${height / 3}" fill="orange"/></svg>`,
        ),
      },
    ])
    .png()
    .toBuffer();
}

/** A ZIP (a generic course file). */
export function zip(): Buffer {
  return buildZip([
    { name: 'readme.txt', data: 'Course material for the E2E suite.\n' },
    { name: 'data/values.csv', data: 'a,b\n1,2\n' },
  ]);
}
