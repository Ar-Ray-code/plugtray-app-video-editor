import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GlobalFonts, loadImage } from '@napi-rs/canvas';
import { FONT_FILES, POSE_IMAGES } from '../public/renderer.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PUBLIC = path.join(ROOT, 'public');

let base = null;
export async function baseResources() {
  if (base) return base;
  for (const [fam, file] of Object.entries(FONT_FILES)) GlobalFonts.registerFromPath(path.join(PUBLIC, 'fonts', file), fam);
  const poses = {};
  for (const m of JSON.parse(await fs.readFile(path.join(PUBLIC, 'characters', 'poses.json'), 'utf8'))) poses[m.id] = m;
  const images = {};
  for (const n of POSE_IMAGES) images[n] = await loadImage(path.join(PUBLIC, 'characters', n + '.png'));
  base = { images, poses };
  return base;
}

export async function projectResources(project, projectDir) {
  const b = await baseResources();
  const images = { ...b.images };
  for (const a of Object.values(project.assets || {})) {
    if (a.type === 'image') images['asset:' + a.id] = await loadImage(path.join(projectDir, 'assets', a.file));
  }
  return { images, poses: b.poses };
}
