// Child process: render a project to MP4 (frames via shared renderer -> ffmpeg NVENC)
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createCanvas } from '@napi-rs/canvas';
import { renderFrame, projectDuration } from '../public/renderer.js';
import { projectResources } from './resources.mjs';

const send = (m) => process.send && process.send(m);

async function main() {
  const [projectFile, out, codecPref, rangeArg] = process.argv.slice(2);
  const project = JSON.parse(await fs.readFile(projectFile, 'utf8'));
  const dir = path.dirname(projectFile);
  const res = await projectResources(project, dir);
  const W = project.width, H = project.height, fps = project.fps || 30;
  let t0 = 0, t1 = project.duration || projectDuration(project);
  if (rangeArg) [t0, t1] = rangeArg.split(':').map(Number);
  const dur = Math.max(0.04, t1 - t0);
  const frames = Math.round(dur * fps);

  // audio graph
  const inputs = [], filters = [], labels = [];
  const soloed = project.tracks.some((t) => t.type === 'audio' && t.solo);
  for (const tr of project.tracks) {
    if (tr.type !== 'audio' || tr.muted || (soloed && !tr.solo)) continue;
    for (const c of tr.clips) {
      const a = project.assets[c.props.asset];
      if (!a) continue;
      const cs = Math.max(c.start, t0), ce = Math.min(c.start + c.dur, t1);
      if (ce <= cs) continue;
      const k = inputs.length / 2 + 1;
      inputs.push('-i', path.join(dir, 'assets', a.file));
      const off = (c.props.offset || 0) + (cs - c.start);
      const delay = Math.round((cs - t0) * 1000);
      const g = (c.props.gain ?? 1) * (tr.gain ?? 1);
      let f = `[${k}:a]atrim=start=${off.toFixed(4)}:duration=${(ce - cs).toFixed(4)},asetpts=PTS-STARTPTS,aresample=48000,volume=${g.toFixed(3)}`;
      if (c.props.fadeIn > 0) f += `,afade=t=in:d=${c.props.fadeIn}`;
      if (c.props.fadeOut > 0) f += `,afade=t=out:st=${Math.max(0, ce - cs - c.props.fadeOut).toFixed(3)}:d=${c.props.fadeOut}`;
      f += `,adelay=${delay}:all=1[a${k}]`;
      filters.push(f);
      labels.push(`[a${k}]`);
    }
  }
  const args = ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${W}x${H}`, '-r', String(fps), '-i', 'pipe:0', ...inputs];
  if (labels.length) {
    filters.push(`${labels.join('')}amix=inputs=${labels.length}:normalize=0:duration=longest,apad,atrim=duration=${dur.toFixed(3)}[aout]`);
    args.push('-filter_complex', filters.join(';'), '-map', '0:v', '-map', '[aout]', '-c:a', 'aac', '-b:a', '192k');
  } else args.push('-map', '0:v');
  const nvenc = codecPref !== 'x264';
  if (nvenc) args.push('-c:v', 'h264_nvenc', '-preset', 'p5', '-tune', 'hq', '-rc', 'vbr', '-cq', '19', '-b:v', '0', '-maxrate', '20M', '-bufsize', '40M');
  else args.push('-c:v', 'libx264', '-preset', 'medium', '-crf', '18');
  args.push('-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-t', dur.toFixed(3), out);

  const ff = spawn('ffmpeg', args, { stdio: ['pipe', 'ignore', 'pipe'] });
  let errText = '';
  ff.stderr.on('data', (d) => { errText += d; });
  const done = new Promise((resolve, reject) => ff.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg ${code}: ${errText.slice(-1500)}`)))));
  ff.stdin.on('error', () => {});
  let failed = null;
  done.catch((e) => { failed = e; });

  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');
  const started = Date.now();
  for (let f = 0; f < frames; f++) {
    const t = t0 + f / fps;
    renderFrame(ctx, project, t, res);
    const img = ctx.getImageData(0, 0, W, H);
    const buf = Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength);
    if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once('drain', r));
    if (f % 15 === 0) send({ type: 'progress', frame: f, frames, fps: f / ((Date.now() - started) / 1000 || 1) });
    if (ff.exitCode !== null || failed) break;
  }
  ff.stdin.end();
  await done;
  send({ type: 'done', frames, seconds: (Date.now() - started) / 1000, codec: nvenc ? 'h264_nvenc' : 'libx264' });
}

main().then(() => process.exit(0)).catch((e) => { send({ type: 'error', error: String(e.message || e) }); process.exit(1); });
