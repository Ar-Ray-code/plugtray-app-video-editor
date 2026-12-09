import { spawn } from 'node:child_process';

export function run(cmd, args, input) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [], err = [];
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => err.push(d));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(`${cmd} exited ${code}: ${Buffer.concat(err).toString().slice(-2000)}`));
    });
    if (input) p.stdin.end(input); else p.stdin.end();
  });
}

export const SR = 24000;

// decode any audio file to mono Float32Array @ SR
export async function decodeF32(file) {
  const buf = await run('ffmpeg', ['-v', 'error', '-i', file, '-ac', '1', '-ar', String(SR), '-f', 'f32le', 'pipe:1']);
  return new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4));
}

export async function writeWav(file, f32) {
  const b = Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
  await run('ffmpeg', ['-v', 'error', '-y', '-f', 'f32le', '-ar', String(SR), '-ac', '1', '-i', 'pipe:0', '-c:a', 'pcm_s16le', file], b);
}

export async function probeDuration(file) {
  const out = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
  return parseFloat(out.toString()) || 0;
}

// RMS envelope, 50 Hz, normalized 0..1 (robust peak = 98th percentile of voiced frames)
export function envelope(f32, rate = 50) {
  const hop = Math.round(SR / rate);
  const n = Math.ceil(f32.length / hop);
  const env = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0, k = 0;
    for (let j = i * hop; j < Math.min(f32.length, (i + 1) * hop); j++) { s += f32[j] * f32[j]; k++; }
    env[i] = k ? Math.sqrt(s / k) : 0;
  }
  const voiced = Array.from(env).filter((v) => v > 0.005).sort((a, b) => a - b);
  const ref = voiced.length ? voiced[Math.floor(voiced.length * 0.98)] : 1;
  const data = Array.from(env, (v) => Math.round(Math.min(1, v / (ref || 1)) * 1000) / 1000);
  return { rate, data };
}

// Recover the converted-user track from converted_mix (= softlimit(user + model)) and model.
// The converter applies y = 0.95*tanh(x/0.95) only when the raw peak exceeded 0.95, so try both and
// keep the candidate with less model leakage where the user is silent and the mix is loud.
export function unmix(mix, model, userSpans) {
  const n = Math.min(mix.length, model.length);
  const lin = new Float32Array(n), inv = new Float32Array(n);
  let peak = 0;
  for (let i = 0; i < n; i++) {
    lin[i] = mix[i] - model[i];
    const x = Math.max(-0.999999, Math.min(0.999999, mix[i] / 0.95));
    inv[i] = 0.95 * Math.atanh(x) - model[i];
    peak = Math.max(peak, Math.abs(mix[i]));
  }
  if (peak <= 0.95 * Math.tanh(1)) return { data: lin, method: 'linear' };
  const silent = new Uint8Array(n).fill(1);
  for (const [s, t] of userSpans) for (let i = Math.max(0, Math.floor((s - 0.5) * SR)); i < Math.min(n, (t + 0.5) * SR); i++) silent[i] = 0;
  let el = 0, ei = 0;
  for (let i = 0; i < n; i++) if (silent[i] && Math.abs(mix[i]) > 0.3) { el += lin[i] * lin[i]; ei += inv[i] * inv[i]; }
  return ei <= el ? { data: inv, method: 'inverse-softlimit' } : { data: lin, method: 'linear' };
}
