import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { fork } from 'node:child_process';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { renderFrame } from '../public/renderer.js';
import { importConversation, listConversations, addAudioAsset, addImageAsset, refreshConvertedAudio, createProject, ARRAY_CHAT, uid } from './project.mjs';
import { projectResources, PUBLIC, ROOT } from './resources.mjs';
import { run } from './audio.mjs';

const PORT = +(process.env.PORT || 8240);
const HOST = process.env.HOST || '0.0.0.0';
const DATA = process.env.DATA_DIR || path.join(ROOT, 'data');
const APP_DIR = process.env.APP_DIR || path.join(ROOT, 'app');
const SKILL_DIR = path.join(ROOT, 'skill');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
fs.mkdirSync(path.join(DATA, 'projects'), { recursive: true });

const MIME = {
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.mp4': 'video/mp4', '.ttf': 'font/ttf', '.svg': 'image/svg+xml',
};

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,X-File-Name');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length,Content-Range,Accept-Ranges');
}
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
async function body(req, limit = 512 * 1024 * 1024) {
  const chunks = [];
  let n = 0;
  for await (const c of req) { n += c.length; if (n > limit) throw new Error('payload too large'); chunks.push(c); }
  return Buffer.concat(chunks);
}
const gzCache = new Map();
const GZ_TYPES = new Set(['.ttf', '.js', '.mjs', '.json', '.css', '.html', '.svg']);
function sendFile(req, res, file, cache = 'no-cache') {
  const ext = path.extname(file).toLowerCase();
  if (!req.headers.range && GZ_TYPES.has(ext) && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    let st;
    try { st = fs.statSync(file); } catch { return json(res, 404, { error: 'not found' }); }
    let hit = gzCache.get(file);
    if (!hit || hit.mtime !== st.mtimeMs) {
      hit = { mtime: st.mtimeMs, buf: zlib.gzipSync(fs.readFileSync(file), { level: 9 }) };
      gzCache.set(file, hit);
    }
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Encoding': 'gzip', 'Vary': 'Accept-Encoding', 'Content-Length': hit.buf.length, 'Cache-Control': cache });
    return res.end(req.method === 'HEAD' ? undefined : hit.buf);
  }
  let st;
  try { st = fs.statSync(file); } catch { return json(res, 404, { error: 'not found' }); }
  if (!st.isFile()) return json(res, 404, { error: 'not found' });
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const range = req.headers.range && /bytes=(\d*)-(\d*)/.exec(req.headers.range);
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': cache };
  if (range) {
    const s = range[1] ? +range[1] : st.size - +range[2];
    const e = range[1] && range[2] ? Math.min(+range[2], st.size - 1) : st.size - 1;
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${s}-${e}/${st.size}`, 'Content-Length': e - s + 1 });
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(file, { start: s, end: e }).pipe(res);
  }
  res.writeHead(200, { ...headers, 'Content-Length': st.size });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}
const safeJoin = (base, rel) => {
  const p = path.resolve(base, '.' + path.sep + rel);
  if (!p.startsWith(path.resolve(base) + path.sep)) throw new Error('bad path');
  return p;
};
const pdir = (id) => {
  if (!/^p_[0-9a-f]{10}$/.test(id)) throw Object.assign(new Error('bad project id'), { code: 400 });
  return path.join(DATA, 'projects', id);
};
async function loadProject(id) {
  return JSON.parse(await fsp.readFile(path.join(pdir(id), 'project.json'), 'utf8'));
}
async function saveProject(p, { snapshot = true } = {}) {
  const dir = pdir(p.id);
  const file = path.join(dir, 'project.json');
  if (snapshot && fs.existsSync(file)) {
    const hd = path.join(dir, 'history');
    await fsp.mkdir(hd, { recursive: true });
    await fsp.copyFile(file, path.join(hd, `${Date.now()}.json`));
    const old = (await fsp.readdir(hd)).sort();
    for (const f of old.slice(0, Math.max(0, old.length - 30))) await fsp.unlink(path.join(hd, f));
  }
  p.updated = new Date().toISOString();
  await fsp.writeFile(file + '.tmp', JSON.stringify(p, null, 1));
  await fsp.rename(file + '.tmp', file);
  return p;
}

const clampNum = (v, a, b) => (Number.isFinite(v) ? Math.max(a, Math.min(b, v)) : b);
const bad = (msg) => Object.assign(new Error(msg), { code: 400 });
const CLIP_TYPES = new Set(['background', 'character', 'bubble', 'solid', 'nameplate', 'text', 'image', 'audio']);
function validateProject(pr) {
  if (!Array.isArray(pr.tracks)) throw bad('tracks must be an array');
  const ids = new Set();
  for (const tr of pr.tracks) {
    if (!tr.id || !['video', 'audio'].includes(tr.type) || !Array.isArray(tr.clips)) throw bad(`bad track ${tr.id}`);
    for (const c of tr.clips) {
      if (!c.id || ids.has(c.id)) throw bad(`missing or duplicate clip id ${c.id}`);
      ids.add(c.id);
      if (!CLIP_TYPES.has(c.type)) throw bad(`unknown clip type ${c.type}`);
      if ((c.type === 'audio') !== (tr.type === 'audio')) throw bad(`clip ${c.id} does not fit track ${tr.id}`);
      if (!(c.start >= 0) || !(c.dur > 0)) throw bad(`clip ${c.id} needs start >= 0 and dur > 0`);
      c.props ||= {};
    }
  }
}
// Small edits without sending the whole project (mainly for AI agents).
function applyOps(pr, ops) {
  if (!Array.isArray(ops)) throw bad('ops must be an array');
  const find = (id) => {
    for (const tr of pr.tracks) { const i = tr.clips.findIndex((c) => c.id === id); if (i >= 0) return { tr, i, c: tr.clips[i] }; }
    throw bad(`no clip ${id}`);
  };
  const track = (id) => pr.tracks.find((t) => t.id === id) || (() => { throw bad(`no track ${id}`); })();
  for (const o of ops) {
    if (o.op === 'update') {
      const { c } = find(o.clip);
      for (const k of ['start', 'dur', 'name']) if (o[k] != null) c[k] = o[k];
      if (o.props) for (const [k, v] of Object.entries(o.props)) { if (v === null) delete c.props[k]; else c.props[k] = v; }
    } else if (o.op === 'add') {
      const c = { id: o.clipData?.id || uid('c_'), name: '', props: {}, ...o.clipData };
      track(o.track).clips.push(c);
    } else if (o.op === 'delete') {
      const { tr, i } = find(o.clip);
      tr.clips.splice(i, 1);
    } else if (o.op === 'move') {
      const { tr, i, c } = find(o.clip);
      tr.clips.splice(i, 1);
      track(o.track).clips.push(c);
    } else if (o.op === 'track') {
      const t = track(o.track);
      for (const k of ['name', 'hidden', 'muted', 'locked', 'solo']) if (o[k] != null) t[k] = o[k];
    } else if (o.op === 'addTrack') {
      if (!['video', 'audio'].includes(o.type)) throw bad('addTrack needs type video|audio');
      const t = { id: o.id || uid(o.type === 'video' ? 'v_' : 'a_'), name: o.name || o.type, type: o.type, clips: [] };
      const at = o.index ?? (o.type === 'video' ? 0 : pr.tracks.length);
      pr.tracks.splice(at, 0, t);
    } else if (o.op === 'project') {
      for (const k of ['name', 'duration']) if (o[k] != null) pr[k] = o[k];
    } else throw bad(`unknown op ${o.op}`);
  }
  for (const tr of pr.tracks) tr.clips.sort((a, b) => a.start - b.start);
  validateProject(pr);
}

// ---------- encoder capability ----------
let nvencOk = null;
async function checkNvenc() {
  try {
    await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=256x256:d=0.2', '-c:v', 'h264_nvenc', '-f', 'null', '-']);
    nvencOk = true;
  } catch (e) { nvencOk = false; console.warn('NVENC unavailable:', e.message.slice(0, 300)); }
}
checkNvenc();

// ---------- render jobs ----------
const jobs = new Map();
function startRender(project, opts = {}) {
  const id = uid('j_');
  const dir = pdir(project.id);
  const rdir = path.join(dir, 'renders');
  fs.mkdirSync(rdir, { recursive: true });
  const stamp = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  const name = `${stamp}${opts.range ? '-part' : ''}.mp4`;
  const out = path.join(rdir, name);
  const snap = path.join(dir, `render-${id}.json`);
  fs.writeFileSync(snap, JSON.stringify(project));
  const codec = opts.codec || (nvencOk === false ? 'x264' : 'nvenc');
  const job = { id, projectId: project.id, status: 'running', progress: 0, frame: 0, frames: 0, fps: 0, codec, file: name, started: Date.now(), error: null };
  jobs.set(id, job);
  const args = [snap, out, codec];
  if (opts.range) args.push(`${opts.range[0]}:${opts.range[1]}`);
  const child = fork(path.join(ROOT, 'src', 'render-worker.mjs'), args, { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  job.child = child;
  child.on('message', (m) => {
    if (m.type === 'progress') Object.assign(job, { frame: m.frame, frames: m.frames, fps: m.fps, progress: m.frame / m.frames });
    if (m.type === 'done') Object.assign(job, { status: 'done', progress: 1, frames: m.frames, seconds: m.seconds, codec: m.codec });
    if (m.type === 'error') Object.assign(job, { status: 'error', error: m.error });
  });
  child.on('exit', (code) => {
    if (job.status === 'running') Object.assign(job, { status: code === 0 ? 'done' : job.cancelled ? 'cancelled' : 'error', error: job.error || (code ? `exit ${code}` : null) });
    fs.rm(snap, () => {});
    if (job.status !== 'done') fs.rm(out, () => {});
    delete job.child;
  });
  return job;
}
const pubJob = (j) => { const { child, ...rest } = j; return rest; };

// ---------- routes ----------
async function handle(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const url = new URL(req.url, 'http://x');
  const p = decodeURIComponent(url.pathname);
  let m;

  if (p === '/api/health') return json(res, 200, { ok: true, version: VERSION, nvenc: nvencOk, conversationImport: !!ARRAY_CHAT, jobs: [...jobs.values()].filter((j) => j.status === 'running').length });
  if (p === '/skills/SKILL.md' || p === '/skills/video-editor/SKILL.md') {
    // Agent-facing guide; {{BASE_URL}} becomes the URL this backend was reached at.
    const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0];
    const base = `${proto}://${req.headers['x-forwarded-host'] || req.headers.host}`;
    const md = (await fsp.readFile(path.join(SKILL_DIR, 'SKILL.md'), 'utf8')).replaceAll('{{BASE_URL}}', base);
    res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(md);
  }
  if (p === '/api/conversations') return json(res, 200, await listConversations(url.searchParams.get('q') || ''));

  if (p === '/api/projects' && req.method === 'GET') {
    const out = [];
    for (const id of await fsp.readdir(path.join(DATA, 'projects'))) {
      try {
        const pr = JSON.parse(await fsp.readFile(path.join(DATA, 'projects', id, 'project.json'), 'utf8'));
        out.push({ id: pr.id, name: pr.name, duration: pr.duration, updated: pr.updated, source: pr.source?.shortId || pr.source?.kind });
      } catch {}
    }
    out.sort((a, b) => (b.updated || '').localeCompare(a.updated || ''));
    return json(res, 200, out);
  }
  if (p === '/api/projects' && req.method === 'POST') {
    return json(res, 200, await createProject(DATA, JSON.parse((await body(req)).toString() || '{}')));
  }
  if (p === '/api/projects/import' && req.method === 'POST') {
    const { conversationId, speakers } = JSON.parse((await body(req)).toString() || '{}');
    if (!conversationId) return json(res, 400, { error: 'conversationId required' });
    return json(res, 200, await importConversation(DATA, conversationId, { speakers }));
  }
  if ((m = p.match(/^\/api\/projects\/(p_[0-9a-f]+)\/meta$/))) {
    const pr = await loadProject(m[1]);
    return json(res, 200, { id: pr.id, name: pr.name, updated: pr.updated });
  }
  if ((m = p.match(/^\/api\/projects\/(p_[0-9a-f]+)\/ops$/)) && req.method === 'POST') {
    const { ops, updated } = JSON.parse((await body(req)).toString() || '{}');
    const pr = await loadProject(m[1]);
    if (updated && updated !== pr.updated) return json(res, 409, { error: 'project was changed by someone else; reload it', updated: pr.updated });
    applyOps(pr, ops);
    return json(res, 200, { ok: true, updated: (await saveProject(pr)).updated });
  }
  if ((m = p.match(/^\/api\/projects\/(p_[0-9a-f]+)$/))) {
    const id = m[1];
    if (req.method === 'GET') return json(res, 200, await loadProject(id));
    if (req.method === 'PUT') {
      const pr = JSON.parse((await body(req, 64 * 1024 * 1024)).toString());
      if (pr.id !== id) return json(res, 400, { error: 'id mismatch' });
      const cur = await loadProject(id);
      // optimistic concurrency: a client that sends the `updated` it loaded must not overwrite newer edits
      if (pr.updated && cur.updated && pr.updated !== cur.updated && !url.searchParams.get('force')) {
        return json(res, 409, { error: 'project was changed by someone else; reload it', updated: cur.updated });
      }
      validateProject(pr);
      pr.assets = { ...cur.assets, ...Object.fromEntries(Object.entries(pr.assets || {}).filter(([k]) => cur.assets[k])) };
      return json(res, 200, { ok: true, updated: (await saveProject(pr)).updated });
    }
    if (req.method === 'DELETE') {
      await fsp.rm(pdir(id), { recursive: true, force: true });
      return json(res, 200, { ok: true });
    }
  }
  if ((m = p.match(/^\/api\/projects\/(p_[0-9a-f]+)\/duplicate$/)) && req.method === 'POST') {
    const src = await loadProject(m[1]);
    const nid = uid('p_');
    await fsp.cp(pdir(src.id), pdir(nid), { recursive: true, filter: (s) => !s.includes(`${path.sep}renders`) && !s.includes(`${path.sep}history`) });
    src.id = nid; src.name += ' のコピー';
    await saveProject(src, { snapshot: false });
    return json(res, 200, src);
  }
  if ((m = p.match(/^\/api\/projects\/(p_[0-9a-f]+)\/history$/))) {
    const hd = path.join(pdir(m[1]), 'history');
    const list = fs.existsSync(hd) ? (await fsp.readdir(hd)).sort().reverse() : [];
    if (req.method === 'GET') return json(res, 200, list.map((f) => ({ id: f.replace('.json', ''), time: new Date(+f.replace('.json', '')).toISOString() })));
  }
  if ((m = p.match(/^\/api\/projects\/(p_[0-9a-f]+)\/history\/(\d+)$/))) {
    return json(res, 200, JSON.parse(await fsp.readFile(path.join(pdir(m[1]), 'history', m[2] + '.json'), 'utf8')));
  }
  if ((m = p.match(/^\/api\/projects\/(p_[0-9a-f]+)\/assets$/)) && req.method === 'POST') {
    const pr = await loadProject(m[1]);
    const name = decodeURIComponent(req.headers['x-file-name'] || 'upload');
    const buf = await body(req);
    const isImg = /\.(png|jpe?g|webp)$/i.test(name) || /^image\//.test(req.headers['content-type'] || '');
    const a = isImg ? await addImageAsset(pdir(pr.id), pr, name, buf, loadImage) : await addAudioAsset(pdir(pr.id), pr, name, buf);
    await saveProject(pr);
    return json(res, 200, a);
  }
  if ((m = p.match(/^\/api\/projects\/(p_[0-9a-f]+)\/refresh-converted$/)) && req.method === 'POST') {
    const pr = await loadProject(m[1]);
    const a = await refreshConvertedAudio(DATA, pr);
    await saveProject(pr);
    return json(res, 200, a);
  }
  if ((m = p.match(/^\/api\/projects\/(p_[0-9a-f]+)\/frame\.png$/))) {
    const pr = req.method === 'POST' ? JSON.parse((await body(req)).toString()) : await loadProject(m[1]);
    const r = await projectResources(pr, pdir(m[1]));
    const scale = clampNum(+(url.searchParams.get('scale') || 1), 0.1, 1);
    const cv = createCanvas(Math.round(pr.width * scale), Math.round(pr.height * scale));
    const ctx = cv.getContext('2d');
    ctx.scale(scale, scale);
    renderFrame(ctx, pr, +(url.searchParams.get('t') || 0), r);
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
    return res.end(await cv.encode('png'));
  }
  if ((m = p.match(/^\/api\/projects\/(p_[0-9a-f]+)\/render$/)) && req.method === 'POST') {
    const opts = JSON.parse((await body(req)).toString() || '{}');
    const pr = opts.project && opts.project.id === m[1] ? opts.project : await loadProject(m[1]);
    if (opts.project) await saveProject({ ...opts.project, assets: (await loadProject(m[1])).assets });
    const running = [...jobs.values()].find((j) => j.status === 'running');
    if (running) return json(res, 409, { error: 'レンダリング実行中です', job: pubJob(running) });
    return json(res, 200, pubJob(startRender({ ...pr, assets: (await loadProject(m[1])).assets }, opts)));
  }
  if ((m = p.match(/^\/api\/projects\/(p_[0-9a-f]+)\/renders$/))) {
    const rd = path.join(pdir(m[1]), 'renders');
    const list = fs.existsSync(rd) ? await fsp.readdir(rd) : [];
    const out = [];
    for (const f of list.filter((x) => x.endsWith('.mp4')).sort().reverse()) {
      const st = await fsp.stat(path.join(rd, f));
      out.push({ file: f, size: st.size, time: st.mtime.toISOString(), url: `/files/projects/${m[1]}/renders/${f}` });
    }
    return json(res, 200, out);
  }
  if ((m = p.match(/^\/api\/projects\/(p_[0-9a-f]+)\/renders\/([\w.-]+\.mp4)$/)) && req.method === 'DELETE') {
    await fsp.rm(path.join(pdir(m[1]), 'renders', m[2]), { force: true });
    return json(res, 200, { ok: true });
  }
  if (p === '/api/jobs') return json(res, 200, [...jobs.values()].map(pubJob).reverse());
  if ((m = p.match(/^\/api\/jobs\/(j_[0-9a-f]+)$/))) {
    const j = jobs.get(m[1]);
    return j ? json(res, 200, pubJob(j)) : json(res, 404, { error: 'no job' });
  }
  if ((m = p.match(/^\/api\/jobs\/(j_[0-9a-f]+)\/cancel$/)) && req.method === 'POST') {
    const j = jobs.get(m[1]);
    if (j?.child) { j.cancelled = true; j.status = 'cancelled'; j.child.kill('SIGTERM'); }
    return json(res, 200, { ok: true });
  }
  if ((m = p.match(/^\/files\/projects\/(p_[0-9a-f]+)\/(assets|renders)\/([\w.-]+)$/))) {
    if (url.searchParams.get('download')) res.setHeader('Content-Disposition', `attachment; filename="${m[3]}"`);
    if (url.searchParams.get('preview') && m[2] === 'assets' && /\.wav$/i.test(m[3])) {
      // small AAC copy for browser preview playback (cached next to the asset)
      const src = path.join(pdir(m[1]), 'assets', m[3]);
      const pv = path.join(pdir(m[1]), 'assets', '.preview', m[3].replace(/\.wav$/i, '.m4a'));
      const st = fs.statSync(src);
      if (!fs.existsSync(pv) || fs.statSync(pv).mtimeMs < st.mtimeMs) {
        fs.mkdirSync(path.dirname(pv), { recursive: true });
        await run('ffmpeg', ['-v', 'error', '-y', '-i', src, '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', pv + '.tmp.m4a']);
        fs.renameSync(pv + '.tmp.m4a', pv);
      }
      return sendFile(req, res, pv);
    }
    return sendFile(req, res, path.join(pdir(m[1]), m[2], m[3]));
  }
  if (p.startsWith('/public/')) return sendFile(req, res, safeJoin(PUBLIC, p.slice(8)), p.endsWith('.js') ? 'no-cache' : 'public, max-age=86400');
  if (p === '/' || p === '/app') { res.writeHead(302, { Location: '/app/' }); return res.end(); }
  if (p.startsWith('/app/')) return sendFile(req, res, safeJoin(APP_DIR, p.slice(5) || 'index.html'));
  return json(res, 404, { error: 'not found' });
}

http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    console.error(req.method, req.url, e);
    if (!res.headersSent) json(res, [400, 501].includes(e.code) ? e.code : e.code === 'ENOENT' ? 404 : e instanceof SyntaxError ? 400 : 500, { error: String(e.message || e) });
    else res.end();
  });
}).listen(PORT, HOST, () => console.log(`video-editor backend ${VERSION} on ${HOST}:${PORT}`));

// warm the gzip cache for the large font files so the first editor load is fast
for (const f of fs.readdirSync(path.join(PUBLIC, 'fonts')).filter((x) => x.endsWith('.ttf'))) {
  const file = path.join(PUBLIC, 'fonts', f);
  zlib.gzip(fs.readFileSync(file), { level: 9 }, (err, buf) => { if (!err) gzCache.set(file, { mtime: fs.statSync(file).mtimeMs, buf }); });
}
