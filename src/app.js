// Video Editor — PlugTray app (frontend). Rendering/encoding runs on a separate backend (server/).
const qs = new URLSearchParams(location.search);
const LS = { api: 've.api', project: 've.project', ai: 've.ai' };
const BUILD_CONFIG = await fetch('config.json', { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
// Served by the backend itself (/app/) → same origin; otherwise the same host on the backend's default port.
const FALLBACK_API = location.pathname.startsWith('/app/') ? location.origin : `${location.protocol}//${location.hostname}:8240`;
const DEFAULT_API = BUILD_CONFIG.apiUrl || FALLBACK_API;
const API = (qs.get('api') || localStorage.getItem(LS.api) || DEFAULT_API).replace(/\/$/, '');

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const r3 = (x) => Math.round(x * 1000) / 1000;
const uid = (p) => p + Math.random().toString(16).slice(2, 12).padEnd(10, '0');

let R; // shared renderer module (loaded from backend so preview == export)
window.__videoEditor = () => ({ S, R });
const S = {
  project: null, res: { images: {}, poses: {} }, buffers: {},
  t: 0, playing: false, sel: null, tool: 'select', pps: 40, snap: true,
  inT: null, outT: null, undo: [], redo: [], dirty: false, saving: false, half: true,
};

// ---------------- utils ----------------
let pointerIsDown = false;
window.addEventListener('pointerdown', () => (pointerIsDown = true), true);
window.addEventListener('pointerup', () => (pointerIsDown = false), true);
window.addEventListener('pointercancel', () => (pointerIsDown = false), true);
const dragging = () => pointerIsDown || inspectorEditing || ['TEXTAREA', 'INPUT'].includes(document.activeElement?.tagName) && document.activeElement.closest('#inspBody, #tab-script');
function toast(msg, err = false) {
  const el = $('#toast');
  el.textContent = msg;
  el.className = 'show' + (err ? ' err' : '');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (el.className = ''), err ? 5000 : 2200);
}
async function api(path, opts = {}) {
  const r = await fetch(API + path, opts);
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : await r.text();
  if (!r.ok) throw new Error((data && data.error) || r.statusText);
  return data;
}
function tc(t, fps = S.project?.fps || 30) {
  t = Math.max(0, t);
  const f = Math.floor(t * fps + 1e-6);
  const ff = f % fps, s = Math.floor(f / fps) % 60, m = Math.floor(f / fps / 60) % 60, h = Math.floor(f / fps / 3600);
  return [h, m, s, ff].map((x) => String(x).padStart(2, '0')).join(':');
}
const fmtS = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;
const P = () => S.project;
const allClips = () => P().tracks.flatMap((tr) => tr.clips.map((c) => ({ c, tr })));
function findClip(id) {
  for (const tr of P().tracks) { const c = tr.clips.find((x) => x.id === id); if (c) return { c, tr }; }
  return null;
}
const duration = () => Math.max(P().duration || 0, R.projectDuration(P()));
const frameDur = () => 1 / (P().fps || 30);

// ---------------- history / save ----------------
function snapshot() { return JSON.stringify({ tracks: P().tracks, name: P().name, width: P().width, height: P().height, fps: P().fps }); }
function pushUndo() {
  S.undo.push(snapshot());
  if (S.undo.length > 200) S.undo.shift();
  S.redo = [];
}
function restore(snap) {
  const o = JSON.parse(snap);
  Object.assign(P(), o);
  if (S.sel && !findClip(S.sel)) S.sel = null;
  changed(false);
}
function undo() { if (!S.undo.length) return; S.redo.push(snapshot()); restore(S.undo.pop()); }
function redo() { if (!S.redo.length) return; S.undo.push(snapshot()); restore(S.redo.pop()); }
function mutate(fn, { history = true } = {}) {
  if (history) pushUndo();
  fn();
  changed();
}
function changed(markDirty = true) {
  if (markDirty) { S.dirty = true; scheduleSave(); }
  renderAll();
}
function scheduleSave() {
  updateSaveState();
  clearTimeout(scheduleSave.t);
  scheduleSave.t = setTimeout(save, 1200);
}
async function save() {
  if (!P() || !S.dirty || S.saving) return;
  S.saving = true; S.dirty = false; updateSaveState();
  const pr = P();
  try {
    const { assets, ...rest } = pr;
    const r = await fetch(`${API}/api/projects/${pr.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...rest, assets: {} }) });
    const data = await r.json().catch(() => ({}));
    if (r.status === 409) {
      // someone else (e.g. an AI agent) saved first: take theirs, keep ours one Ctrl+Z away
      S.saving = false;
      await reloadFromServer({ keepLocalInUndo: true });
      toast('他の編集（AIなど）と競合しました。最新版を読み込みました（Ctrl+Z で自分の変更に戻せます）', true);
      return;
    }
    if (!r.ok) throw new Error(data.error || r.statusText);
    if (P() === pr) pr.updated = data.updated;
  } catch (e) { S.dirty = true; toast('保存に失敗: ' + e.message, true); }
  S.saving = false; updateSaveState();
  if (S.dirty) scheduleSave();
}
// pick up `updated` after server-side changes we caused ourselves (asset upload, re-fetch, …)
async function syncUpdated() {
  try { const m = await api(`/api/projects/${P().id}/meta`); P().updated = m.updated; } catch {}
}
// Apply a newer server copy (edited by an agent or another window) without losing the view state.
async function reloadFromServer({ keepLocalInUndo = false } = {}) {
  const pr = await api(`/api/projects/${P().id}`);
  if (keepLocalInUndo) S.undo.push(snapshot()); else pushUndo();
  S.redo = [];
  const wasPlaying = S.playing;
  if (wasPlaying) stop();
  S.project = pr; S.dirty = false;
  if (S.sel && !findClip(S.sel)) S.sel = null;
  await loadProjectAssets();
  renderAll(); updateSaveState();
  if (wasPlaying) play();
}
// Poll for external edits (AI agents use the same HTTP API).
setInterval(async () => {
  if (!P() || S.dirty || S.saving || document.hidden || dragging()) return;
  try {
    const m = await api(`/api/projects/${P().id}/meta`);
    if (m.updated && P().updated && m.updated !== P().updated && !S.dirty && !S.saving) {
      await reloadFromServer();
      toast('外部の編集（AIなど）を反映しました（Ctrl+Z で取り消し）');
      aiPanelPoke();
    }
  } catch {}
}, 2500);
function updateSaveState() {
  $('#saveState').textContent = S.saving ? '保存中…' : S.dirty ? '● 未保存' : P() ? '✓ 保存済み' : '';
  $('#btnUndo').disabled = !S.undo.length;
  $('#btnRedo').disabled = !S.redo.length;
}

// ---------------- loading ----------------
async function loadFonts() {
  await Promise.all(Object.entries(R.FONT_FILES).map(async ([fam, file]) => {
    const ff = new FontFace(fam, `url(${API}/public/fonts/${file})`);
    document.fonts.add(await ff.load());
  }));
}
function loadImg(url) {
  return new Promise((res, rej) => { const i = new Image(); i.crossOrigin = 'anonymous'; i.onload = () => res(i); i.onerror = () => rej(new Error('image ' + url)); i.src = url; });
}
async function loadBase() {
  const poses = await api('/public/characters/poses.json');
  for (const m of poses) S.res.poses[m.id] = m;
  // lightweight WebP for the preview; the export uses the lossless PNGs on the server
  await Promise.all(R.POSE_IMAGES.map(async (n) => { S.res.images[n] = await loadImg(`${API}/public/characters/${n}.webp`); }));
}
let actx;
function audioCtx() { if (!actx) actx = new AudioContext(); return actx; }
async function loadProjectAssets() {
  const pr = P();
  await Promise.all(Object.values(pr.assets).map(async (a) => {
    const url = `${API}/files/projects/${pr.id}/assets/${a.file}?v=${a.version || 0}`;
    if (a.type === 'image' && !S.res.images['asset:' + a.id]) S.res.images['asset:' + a.id] = await loadImg(url);
    if (a.type === 'audio' && !S.buffers[a.id]) {
      const ab = await (await fetch(url + '&preview=1')).arrayBuffer(); // AAC preview copy (export uses the WAV)
      S.buffers[a.id] = await audioCtx().decodeAudioData(ab);
    }
  }));
}
async function openProject(id) {
  stop();
  const pr = await api(`/api/projects/${id}`);
  S.project = pr; S.buffers = {}; S.undo = []; S.redo = []; S.sel = null; S.t = 0; S.inT = S.outT = null; S.dirty = false;
  for (const k of Object.keys(S.res.images)) if (k.startsWith('asset:')) delete S.res.images[k];
  localStorage.setItem(LS.project, id);
  history.replaceState(null, '', `?${new URLSearchParams({ ...Object.fromEntries(qs), project: id })}`);
  $('#projName').value = pr.name;
  fitZoom();
  renderAll();
  toast('音声を読み込み中…');
  await loadProjectAssets();
  renderAll();
  toast('プロジェクトを開きました');
  AIS.session = aiStore()[id] || null; AIS.sig = '';
  if (!$('#tab-ai').classList.contains('hidden')) renderAiTab(); else aiPoll();
}

// ---------------- playback ----------------
let playNodes = [], playStartCtx = 0, playStartT = 0, raf = 0;
function play() {
  if (!P() || S.playing) return;
  const ac = audioCtx();
  ac.resume();
  if (S.t >= duration() - 0.01) S.t = 0;
  S.playing = true;
  playStartCtx = ac.currentTime + 0.05;
  playStartT = S.t;
  const soloed = P().tracks.some((t) => t.type === 'audio' && t.solo);
  for (const tr of P().tracks) {
    if (tr.type !== 'audio' || tr.muted || (soloed && !tr.solo)) continue;
    for (const c of tr.clips) {
      const buf = S.buffers[c.props.asset];
      if (!buf) continue;
      const end = c.start + c.dur;
      if (end <= S.t) continue;
      const from = Math.max(S.t, c.start);
      const src = ac.createBufferSource();
      src.buffer = buf;
      const g = ac.createGain();
      const gain = (c.props.gain ?? 1) * (tr.gain ?? 1);
      const when = playStartCtx + (from - S.t);
      const off = (c.props.offset || 0) + (from - c.start);
      const len = end - from;
      g.gain.setValueAtTime(gain, 0);
      if (c.props.fadeIn > 0 && from < c.start + c.props.fadeIn) {
        g.gain.setValueAtTime(gain * ((from - c.start) / c.props.fadeIn), when);
        g.gain.linearRampToValueAtTime(gain, when + (c.start + c.props.fadeIn - from));
      }
      if (c.props.fadeOut > 0) {
        const fs = Math.max(from, end - c.props.fadeOut);
        g.gain.setValueAtTime(gain, playStartCtx + (fs - S.t));
        g.gain.linearRampToValueAtTime(0, playStartCtx + (end - S.t));
      }
      src.connect(g).connect(ac.destination);
      src.start(when, off, len);
      playNodes.push(src);
    }
  }
  $('#btnPlay').textContent = '❚❚';
  const loop = () => {
    if (!S.playing) return;
    S.t = playStartT + Math.max(0, ac.currentTime - playStartCtx);
    const endT = S.outT != null && playStartT < S.outT ? S.outT : duration();
    if (S.t >= endT) { S.t = endT; stop(); }
    drawMonitor(); updatePlayhead(); highlightScript();
    raf = requestAnimationFrame(loop);
  };
  raf = requestAnimationFrame(loop);
}
function stop() {
  S.playing = false;
  cancelAnimationFrame(raf);
  for (const n of playNodes) try { n.stop(); } catch {}
  playNodes = [];
  $('#btnPlay').textContent = '▶';
  if (P()) { drawMonitor(); updatePlayhead(); }
}
function seek(t, keepPlaying = true) {
  const was = S.playing;
  if (was) stop();
  S.t = clamp(t, 0, duration());
  drawMonitor(); updatePlayhead(); highlightScript();
  if (was && keepPlaying) play();
}

// ---------------- monitor ----------------
const mon = $('#monitor');
const mctx = mon.getContext('2d');
function drawMonitor() {
  if (!P() || !R) return;
  const scale = S.half ? 0.5 : 1;
  const W = P().width * scale, H = P().height * scale;
  if (mon.width !== W || mon.height !== H) { mon.width = W; mon.height = H; }
  mctx.setTransform(scale, 0, 0, scale, 0, 0);
  R.renderFrame(mctx, P(), S.t, S.res, { selectedId: S.playing ? null : S.sel, drawSelection: !S.playing });
  $('#timecode').textContent = tc(S.t);
  $('#durcode').textContent = tc(duration());
  layoutOverlay();
}
function layoutOverlay() {
  const ov = $('#monitorOverlay');
  const r = mon.getBoundingClientRect(), w = $('#monitorWrap').getBoundingClientRect();
  ov.className = $('#optSafe').checked ? 'safe' : '';
  Object.assign(ov.style, { left: r.left - w.left + r.width * 0.05 + 'px', top: r.top - w.top + r.height * 0.05 + 'px', width: r.width * 0.9 + 'px', height: r.height * 0.9 + 'px' });
}
function monPoint(e) {
  const r = mon.getBoundingClientRect();
  return { x: ((e.clientX - r.left) / r.width) * P().width, y: ((e.clientY - r.top) / r.height) * P().height };
}
function hitTest(pt) {
  const vt = P().tracks.filter((t) => t.type === 'video' && !t.hidden);
  for (const tr of vt) {
    const c = R.clipAt(tr, S.t);
    if (!c || c.type === 'background') continue;
    const b = R.clipBounds(mctx, P(), c, S.res);
    if (b && pt.x >= b.x && pt.x <= b.x + b.w && pt.y >= b.y && pt.y <= b.y + b.h) return { c, tr };
  }
  return null;
}
mon.addEventListener('pointerdown', (e) => {
  if (!P()) return;
  const pt = monPoint(e);
  let mode = 'move', hit = null;
  const cur = S.sel && findClip(S.sel);
  if (cur && cur.c.type === 'bubble' && S.t >= cur.c.start && S.t < cur.c.start + cur.c.dur) {
    const p = cur.c.props;
    if (p.tailX != null && Math.hypot(pt.x - p.tailX, pt.y - p.tailY) < 26) { hit = cur; mode = 'tail'; }
    else if (Math.abs(pt.x - (p.x + p.w)) < 26 && Math.abs(pt.y - (p.y + p.h)) < 26) { hit = cur; mode = 'resize'; }
  }
  if (!hit) hit = hitTest(pt);
  if (!hit) { select(null); return; }
  if (hit.c.id !== S.sel) select(hit.c.id);
  if (hit.tr.locked) return;
  const p0 = JSON.parse(JSON.stringify(hit.c.props));
  let pushed = false;
  mon.setPointerCapture(e.pointerId);
  const mv = (ev) => {
    const q = monPoint(ev);
    const dx = Math.round(q.x - pt.x), dy = Math.round(q.y - pt.y);
    if (!pushed && Math.abs(dx) + Math.abs(dy) < 2) return;
    if (!pushed) { pushUndo(); pushed = true; }
    const p = hit.c.props;
    if (mode === 'tail') { p.tailX = p0.tailX + dx; p.tailY = p0.tailY + dy; }
    else if (mode === 'resize') { p.w = Math.max(120, p0.w + dx); p.h = Math.max(80, p0.h + dy); }
    else {
      p.x = (p0.x ?? 0) + dx; p.y = (p0.y ?? 0) + dy;
      if (hit.c.type === 'bubble' && p0.tailX != null) { p.tailX = p0.tailX + dx; p.tailY = p0.tailY + dy; }
    }
    drawMonitor(); renderInspectorValues();
  };
  const up = () => {
    mon.removeEventListener('pointermove', mv); mon.removeEventListener('pointerup', up);
    if (pushed) changed();
  };
  mon.addEventListener('pointermove', mv); mon.addEventListener('pointerup', up);
});
new ResizeObserver(() => layoutOverlay()).observe($('#monitorWrap'));

// ---------------- selection ----------------
function select(id) {
  S.sel = id;
  renderTimeline(); renderInspector(); drawMonitor(); renderScriptSel();
}

// ---------------- timeline ----------------
const TRACK_H = { video: 30, audio: 50 };
const scrollEl = $('#tlScroll');
const xOf = (t) => t * S.pps;
const tOf = (x) => x / S.pps;
function fitZoom() {
  const w = scrollEl.clientWidth - 30;
  S.pps = clamp(w / Math.max(5, duration()), 5, 600);
  $('#zoom').value = S.pps;
}
function trackLabel(tr) {
  const list = P().tracks.filter((t) => t.type === tr.type);
  const idx = list.length - list.indexOf(tr);
  return (tr.type === 'video' ? 'V' : 'A') + (tr.type === 'video' ? idx : list.indexOf(tr) + 1);
}
function renderTimeline() {
  if (!P()) return;
  const total = duration() + 30;
  const inner = $('#tlInner');
  inner.style.width = xOf(total) + 'px';
  // headers
  const hh = $('#trackHeaders');
  hh.innerHTML = '';
  const tracksEl = $('#tracks');
  tracksEl.innerHTML = '';
  const selInfo = S.sel && findClip(S.sel);
  P().tracks.forEach((tr, i) => {
    const h = TRACK_H[tr.type];
    const head = document.createElement('div');
    head.className = 'th ' + tr.type + (selInfo && selInfo.tr === tr ? ' sel' : '');
    head.style.height = h + 'px';
    const vis = tr.type === 'video'
      ? `<button data-a="hide" class="${tr.hidden ? 'off' : ''}" title="表示/非表示">${tr.hidden ? '◌' : '👁'}</button>`
      : `<button data-a="mute" class="${tr.muted ? 'off' : ''}" title="ミュート">M</button><button data-a="solo" class="${tr.solo ? 'on' : ''}" title="ソロ">S</button>`;
    head.innerHTML = `<span class="tid">${trackLabel(tr)}</span><span class="tname" title="ダブルクリックで名前変更">${esc(tr.name)}</span>${vis}
      <button data-a="lock" class="${tr.locked ? 'on' : ''}" title="ロック">${tr.locked ? '🔒' : '🔓'}</button>
      <button data-a="up" title="上へ (前面)">▲</button><button data-a="down" title="下へ (背面)">▼</button><button data-a="del" title="トラック削除">✕</button>`;
    head.querySelector('.tname').ondblclick = () => {
      const n = prompt('トラック名', tr.name);
      if (n) mutate(() => (tr.name = n));
    };
    head.onclick = (e) => {
      const a = e.target.dataset?.a;
      if (!a) return;
      if (a === 'hide') mutate(() => (tr.hidden = !tr.hidden));
      if (a === 'mute') mutate(() => (tr.muted = !tr.muted));
      if (a === 'solo') mutate(() => (tr.solo = !tr.solo));
      if (a === 'lock') mutate(() => (tr.locked = !tr.locked));
      if (a === 'up' || a === 'down') {
        const same = P().tracks.filter((t) => t.type === tr.type);
        const j = same.indexOf(tr) + (a === 'up' ? -1 : 1);
        if (j < 0 || j >= same.length) return;
        mutate(() => {
          const ia = P().tracks.indexOf(tr), ib = P().tracks.indexOf(same[j]);
          [P().tracks[ia], P().tracks[ib]] = [P().tracks[ib], P().tracks[ia]];
        });
      }
      if (a === 'del') {
        if (tr.clips.length && !confirm(`「${tr.name}」と ${tr.clips.length} 個のクリップを削除しますか？`)) return;
        mutate(() => P().tracks.splice(P().tracks.indexOf(tr), 1));
      }
    };
    hh.appendChild(head);

    const row = document.createElement('div');
    row.className = 'track ' + tr.type + (tr.locked ? ' locked' : '');
    row.style.height = h + 'px';
    row.dataset.track = tr.id;
    for (const c of tr.clips) row.appendChild(clipEl(c, tr, h));
    tracksEl.appendChild(row);
  });
  // io range
  const io = $('#ioRange');
  if (S.inT != null || S.outT != null) {
    const a = S.inT ?? 0, b = S.outT ?? duration();
    Object.assign(io.style, { display: 'block', left: xOf(a) + 'px', width: Math.max(1, xOf(b - a)) + 'px' });
  } else io.style.display = 'none';
  drawRuler();
  updatePlayhead();
  updateSaveState();
}
function clipEl(c, tr, h) {
  const el = document.createElement('div');
  const ty = R.CLIP_TYPES[c.type] || { color: '#666' };
  let color = ty.color;
  if (c.type === 'bubble' || c.type === 'nameplate') color = c.props.border && c.type === 'bubble' ? shade(c.props.border) : shade(c.props.bg || color);
  el.className = 'clip' + (c.id === S.sel ? ' sel' : '') + (c.type === 'bubble' && c.props.originalText != null && c.props.text !== c.props.originalText ? ' edited' : '');
  el.style.left = xOf(c.start) + 'px';
  el.style.width = Math.max(3, xOf(c.dur)) + 'px';
  el.style.background = color;
  el.dataset.id = c.id;
  const label = c.type === 'bubble' || c.type === 'text' || c.type === 'nameplate' ? c.props.text : c.type === 'character' ? `${c.name} · ${R.POSE_FAMILIES[c.props.pose]?.label || c.props.pose}` : c.name;
  el.innerHTML = `<span class="lbl">${esc(label || ty.label)}</span><div class="h l"></div><div class="h r"></div>`;
  el.title = `${ty.label || c.type}: ${label || ''}\n${fmtS(c.start)} → ${fmtS(c.start + c.dur)} (${c.dur.toFixed(2)}s)`;
  if (c.type === 'audio') {
    const cv = document.createElement('canvas');
    cv.className = 'wave';
    const w = Math.min(8000, Math.max(3, Math.round(xOf(c.dur))));
    cv.width = w; cv.height = h - 4;
    drawWave(cv, c);
    el.prepend(cv);
  }
  el.addEventListener('pointerdown', (e) => clipPointerDown(e, c, tr, el));
  el.addEventListener('dblclick', () => { if (c.type === 'bubble' || c.type === 'text' || c.type === 'nameplate') { const ta = $('#inspBody textarea, #inspBody input[data-k=text]'); ta && ta.focus(); } });
  return el;
}
function shade(hex) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(hex || '');
  if (!m) return hex;
  const f = (v) => Math.round(parseInt(v, 16) * 0.62).toString(16).padStart(2, '0');
  return '#' + f(m[1]) + f(m[2]) + f(m[3]);
}
function drawWave(cv, c) {
  const a = P().assets[c.props.asset];
  if (!a?.envelope) return;
  const g = cv.getContext('2d');
  const { rate, data } = a.envelope;
  g.fillStyle = '#9ff3dd';
  const H = cv.height, mid = H / 2;
  for (let x = 0; x < cv.width; x++) {
    const t0 = (c.props.offset || 0) + tOf(x), t1 = t0 + tOf(1);
    let m = 0;
    for (let i = Math.floor(t0 * rate); i <= Math.floor(t1 * rate); i++) m = Math.max(m, data[i] || 0);
    const hh = Math.max(0.5, m * (H / 2 - 3) * Math.min(2, c.props.gain ?? 1));
    g.fillRect(x, mid - hh, 1, hh * 2);
  }
}
function drawRuler() {
  const cv = $('#ruler');
  const w = scrollEl.clientWidth;
  cv.width = w; cv.style.width = w + 'px';
  cv.style.left = scrollEl.scrollLeft + 'px';
  cv.style.position = 'sticky';
  const g = cv.getContext('2d');
  g.clearRect(0, 0, w, 26);
  g.fillStyle = '#2b2d32'; g.fillRect(0, 0, w, 26);
  const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120];
  const step = steps.find((s) => s * S.pps >= 70) || 300;
  const minor = step / 5;
  const t0 = tOf(scrollEl.scrollLeft), t1 = tOf(scrollEl.scrollLeft + w);
  g.strokeStyle = '#6b6e76'; g.fillStyle = '#b8bac0'; g.font = '11px ui-monospace, monospace';
  for (let t = Math.floor(t0 / minor) * minor; t <= t1; t += minor) {
    const x = Math.round(xOf(t) - scrollEl.scrollLeft) + 0.5;
    const major = Math.abs(t / step - Math.round(t / step)) < 1e-6;
    g.beginPath(); g.moveTo(x, major ? 10 : 18); g.lineTo(x, 26); g.stroke();
    if (major) g.fillText(step < 1 ? t.toFixed(1) + 's' : fmtS(Math.round(t)).replace(/\.0$/, ''), x + 3, 11);
  }
  if (S.inT != null) { g.fillStyle = '#2d8cff'; g.fillRect(xOf(S.inT) - scrollEl.scrollLeft, 0, 3, 26); }
  if (S.outT != null) { g.fillStyle = '#2d8cff'; g.fillRect(xOf(S.outT) - scrollEl.scrollLeft - 3, 0, 3, 26); }
}
function updatePlayhead() {
  $('#playhead').style.left = xOf(S.t) + 'px';
  if (S.playing) {
    const x = xOf(S.t), l = scrollEl.scrollLeft, w = scrollEl.clientWidth;
    if (x > l + w - 40 || x < l) scrollEl.scrollLeft = x - 60;
  }
  $('#timecode').textContent = tc(S.t);
}
scrollEl.addEventListener('scroll', () => {
  $('#trackHeaders').style.transform = `translateY(${-scrollEl.scrollTop}px)`;
  drawRuler();
});
// ruler scrub
$('#ruler').addEventListener('pointerdown', (e) => {
  const cv = $('#ruler');
  cv.setPointerCapture(e.pointerId);
  const at = (ev) => tOf(ev.clientX - cv.getBoundingClientRect().left + scrollEl.scrollLeft);
  const was = S.playing; if (was) stop();
  seek(at(e), false);
  const mv = (ev) => seek(snapTime(at(ev), null, true), false);
  const up = () => { cv.removeEventListener('pointermove', mv); cv.removeEventListener('pointerup', up); hideSnap(); if (was) play(); };
  cv.addEventListener('pointermove', mv); cv.addEventListener('pointerup', up);
});
$('#tracks').addEventListener('pointerdown', (e) => {
  if (e.target.closest('.clip')) return;
  select(null);
  const r = $('#tracks').getBoundingClientRect();
  seek(tOf(e.clientX - r.left), false);
});
scrollEl.addEventListener('wheel', (e) => {
  if (e.ctrlKey || e.metaKey) {
    e.preventDefault();
    const r = scrollEl.getBoundingClientRect();
    const mx = e.clientX - r.left;
    const tAt = tOf(scrollEl.scrollLeft + mx);
    S.pps = clamp(S.pps * (e.deltaY < 0 ? 1.15 : 1 / 1.15), 5, 600);
    $('#zoom').value = S.pps;
    renderTimeline();
    scrollEl.scrollLeft = xOf(tAt) - mx;
  } else if (!e.shiftKey && Math.abs(e.deltaY) > Math.abs(e.deltaX) && scrollEl.scrollHeight <= scrollEl.clientHeight + 2) {
    e.preventDefault();
    scrollEl.scrollLeft += e.deltaY;
  }
}, { passive: false });

function snapPoints(excludeId) {
  const pts = [0, S.t];
  if (S.inT != null) pts.push(S.inT);
  if (S.outT != null) pts.push(S.outT);
  for (const { c } of allClips()) if (c.id !== excludeId) pts.push(c.start, c.start + c.dur);
  return pts;
}
function snapTime(t, excludeId, show = false, pts) {
  if (!S.snap) return t;
  pts = pts || snapPoints(excludeId);
  const th = 8 / S.pps;
  let best = null;
  for (const p of pts) if (Math.abs(p - t) < th && (best == null || Math.abs(p - t) < Math.abs(best - t))) best = p;
  if (best != null) { if (show) showSnap(best); return best; }
  if (show) hideSnap();
  return t;
}
function showSnap(t) { const s = $('#snapLine'); s.style.display = 'block'; s.style.left = xOf(t) + 'px'; }
function hideSnap() { $('#snapLine').style.display = 'none'; }

// Premiere-style overwrite: clear [s,e) on a track (except one clip)
function overwrite(tr, s, e, exceptId) {
  const out = [];
  for (const c of tr.clips) {
    if (c.id === exceptId) { out.push(c); continue; }
    const cs = c.start, ce = c.start + c.dur;
    if (ce <= s || cs >= e) { out.push(c); continue; }
    if (cs >= s && ce <= e) continue; // fully covered
    if (cs < s && ce > e) { // split around
      const right = JSON.parse(JSON.stringify(c));
      right.id = uid('c_');
      c.dur = r3(s - cs);
      right.start = r3(e); right.dur = r3(ce - e);
      if (right.type === 'audio') right.props.offset = r3((right.props.offset || 0) + (e - cs));
      out.push(c, right);
      continue;
    }
    if (cs < s) { c.dur = r3(s - cs); out.push(c); continue; }
    // cs >= s && ce > e : trim head
    if (c.type === 'audio') c.props.offset = r3((c.props.offset || 0) + (e - cs));
    c.dur = r3(ce - e); c.start = r3(e);
    out.push(c);
  }
  tr.clips = out.sort((a, b) => a.start - b.start);
}

function clipPointerDown(e, c, tr, el) {
  if (e.button !== 0) return;
  e.stopPropagation();
  const r = $('#tracks').getBoundingClientRect();
  if (S.tool === 'razor') {
    if (tr.locked) return;
    const t = snapTime(tOf(e.clientX - r.left), null);
    splitClip(c, tr, t);
    return;
  }
  if (S.sel !== c.id) { select(c.id); el = document.querySelector(`.clip[data-id="${c.id}"]`); if (!el) return; }
  if (tr.locked) return;
  const edge = e.target.classList.contains('l') ? 'l' : e.target.classList.contains('r') ? 'r' : null;
  const x0 = e.clientX, y0 = e.clientY;
  const orig = { start: c.start, dur: c.dur, offset: c.props.offset || 0 };
  const pts = snapPoints(c.id);
  let pushed = false, targetTr = tr;
  el.setPointerCapture(e.pointerId);
  const asset = c.type === 'audio' ? P().assets[c.props.asset] : null;
  const neighbors = tr.clips.filter((x) => x.id !== c.id);
  const prevEnd = Math.max(0, ...neighbors.filter((x) => x.start + x.dur <= orig.start + 1e-6).map((x) => x.start + x.dur));
  const nextStart = Math.min(1e9, ...neighbors.filter((x) => x.start >= orig.start + orig.dur - 1e-6).map((x) => x.start));
  const mv = (ev) => {
    const dx = ev.clientX - x0;
    if (!pushed && Math.abs(dx) < 3 && Math.abs(ev.clientY - y0) < 6) return;
    if (!pushed) { pushUndo(); pushed = true; }
    const dt = tOf(dx);
    if (edge === 'l') {
      let ns = snapTime(orig.start + dt, c.id, true, pts);
      let lo = Math.max(prevEnd, 0);
      if (asset) lo = Math.max(lo, orig.start - orig.offset);
      ns = clamp(ns, lo, orig.start + orig.dur - 0.05);
      c.start = r3(ns); c.dur = r3(orig.start + orig.dur - ns);
      if (asset) c.props.offset = r3(orig.offset + (ns - orig.start));
    } else if (edge === 'r') {
      let ne = snapTime(orig.start + orig.dur + dt, c.id, true, pts);
      let hi = nextStart;
      if (asset) hi = Math.min(hi, orig.start + (asset.duration - orig.offset));
      ne = clamp(ne, orig.start + 0.05, hi);
      c.dur = r3(ne - orig.start);
    } else {
      let ns = Math.max(0, orig.start + dt);
      const sEnd = snapTime(ns + orig.dur, c.id, false, pts);
      const sStart = snapTime(ns, c.id, false, pts);
      if (sStart !== ns) { ns = sStart; showSnap(ns); }
      else if (sEnd !== ns + orig.dur) { ns = sEnd - orig.dur; showSnap(sEnd); }
      else hideSnap();
      c.start = r3(Math.max(0, ns));
      // vertical: move to another track of the same type
      const rowEl = document.elementsFromPoint(ev.clientX, ev.clientY).find((n) => n.classList?.contains('track'));
      const nt = rowEl && P().tracks.find((t) => t.id === rowEl.dataset.track);
      if (nt && nt.type === tr.type && !nt.locked && nt !== targetTr) {
        targetTr.clips.splice(targetTr.clips.indexOf(c), 1);
        nt.clips.push(c);
        targetTr = nt;
        rowEl.appendChild(el);
      }
    }
    el.style.left = xOf(c.start) + 'px';
    el.style.width = Math.max(3, xOf(c.dur)) + 'px';
    drawMonitor();
  };
  const up = () => {
    el.removeEventListener('pointermove', mv); el.removeEventListener('pointerup', up);
    hideSnap();
    if (!pushed) return;
    if (!edge) overwrite(targetTr, c.start, c.start + c.dur, c.id);
    targetTr.clips.sort((a, b) => a.start - b.start);
    changed();
  };
  el.addEventListener('pointermove', mv); el.addEventListener('pointerup', up);
}

function splitClip(c, tr, t) {
  if (t <= c.start + 0.02 || t >= c.start + c.dur - 0.02) return false;
  mutate(() => {
    const right = JSON.parse(JSON.stringify(c));
    right.id = uid('c_');
    right.start = r3(t); right.dur = r3(c.start + c.dur - t);
    if (c.type === 'audio') right.props.offset = r3((c.props.offset || 0) + (t - c.start));
    c.dur = r3(t - c.start);
    tr.clips.push(right);
    tr.clips.sort((a, b) => a.start - b.start);
    S.sel = right.id;
  });
  return true;
}
function splitAtPlayhead() {
  const t = S.t;
  const sel = S.sel && findClip(S.sel);
  if (sel && t > sel.c.start && t < sel.c.start + sel.c.dur) { splitClip(sel.c, sel.tr, t); return; }
  // no selection: split every unlocked clip under the playhead
  const hits = P().tracks.filter((tr) => !tr.locked).map((tr) => ({ tr, c: R.clipAt(tr, t) })).filter((x) => x.c && t > x.c.start + 0.02 && t < x.c.start + x.c.dur - 0.02);
  if (!hits.length) return;
  mutate(() => {
    for (const { tr, c } of hits) {
      const right = JSON.parse(JSON.stringify(c));
      right.id = uid('c_'); right.start = r3(t); right.dur = r3(c.start + c.dur - t);
      if (c.type === 'audio') right.props.offset = r3((c.props.offset || 0) + (t - c.start));
      c.dur = r3(t - c.start);
      tr.clips.push(right); tr.clips.sort((a, b) => a.start - b.start);
    }
  });
}
function deleteSel() {
  const s = S.sel && findClip(S.sel);
  if (!s || s.tr.locked) return;
  mutate(() => { s.tr.clips.splice(s.tr.clips.indexOf(s.c), 1); S.sel = null; });
}
function duplicateSel() {
  const s = S.sel && findClip(S.sel);
  if (!s || s.tr.locked) return;
  mutate(() => {
    const n = JSON.parse(JSON.stringify(s.c));
    n.id = uid('c_'); n.start = r3(s.c.start + s.c.dur);
    overwrite(s.tr, n.start, n.start + n.dur);
    s.tr.clips.push(n); s.tr.clips.sort((a, b) => a.start - b.start);
    S.sel = n.id;
  });
}
function mergeSel() {
  const s = S.sel && findClip(S.sel);
  if (!s || s.c.type !== 'bubble') return toast('吹き出しクリップを選択してください');
  const i = s.tr.clips.indexOf(s.c);
  const nx = s.tr.clips[i + 1];
  if (!nx || nx.type !== 'bubble') return toast('同じトラックに次の吹き出しがありません');
  mutate(() => {
    s.c.props.text = (s.c.props.text || '') + (nx.props.text || '');
    if (s.c.props.originalText != null) s.c.props.originalText = (s.c.props.originalText || '') + (nx.props.originalText ?? nx.props.text ?? '');
    s.c.dur = r3(nx.start + nx.dur - s.c.start);
    s.tr.clips.splice(i + 1, 1);
  });
}
let clipboard = null;
function addClip(type, extra = {}) {
  if (!P()) return;
  const defaults = {
    bubble: { name: '吹き出し', props: { text: 'テキスト', x: 600, y: 690, w: 760, h: 350, border: '#ff6fae', tailX: 1420, tailY: 760, fontSize: 52 }, dur: 3 },
    text: { name: 'テキスト', props: { text: 'テロップ', x: 960, y: 140, fontSize: 80, color: '#ffffff', stroke: '#000000', strokeWidth: 14, align: 'center' }, dur: 3 },
    nameplate: { name: '名札', props: { text: 'name', bg: '#19c3e6', x: 960, y: 1000, fontSize: 56 }, dur: 5 },
    character: { name: 'キャラ', props: { pose: 'talk', x: 960, y: 1080, scale: 1.25, flip: false, cropBottom: 560, lipSync: 'none' }, dur: 5 },
    solid: { name: '暗転', props: { color: '#000000', fadeIn: 1, fadeOut: 0 }, dur: 2 },
    background: { name: '背景', props: { colorA: '#ffe14d', colorB: '#ffffff', tile: 120, speed: 50, angle: 135 }, dur: duration() },
    image: { name: '画像', props: { x: 960, y: 540, scale: 1 }, dur: 5 },
    audio: { name: '音声', props: { offset: 0, gain: 1 }, dur: 5 },
  }[type];
  const isAudio = type === 'audio';
  const clip = { id: uid('c_'), type, name: extra.name || defaults.name, start: r3(S.t), dur: r3(extra.dur || defaults.dur), props: { ...defaults.props, ...(extra.props || {}) } };
  mutate(() => {
    let tr = S.sel && findClip(S.sel)?.tr;
    if (!tr || tr.type !== (isAudio ? 'audio' : 'video') || tr.locked) {
      tr = P().tracks.find((t) => t.type === (isAudio ? 'audio' : 'video') && !t.locked && !t.clips.some((c) => c.start < clip.start + clip.dur && c.start + c.dur > clip.start));
    }
    if (!tr) { tr = { id: uid('t_'), name: isAudio ? 'オーディオ' : 'ビデオ', type: isAudio ? 'audio' : 'video', clips: [] }; isAudio ? P().tracks.push(tr) : P().tracks.unshift(tr); }
    overwrite(tr, clip.start, clip.start + clip.dur);
    tr.clips.push(clip); tr.clips.sort((a, b) => a.start - b.start);
    S.sel = clip.id;
  });
}

// ---------------- inspector ----------------
const FIELDS = {
  bubble: [
    ['テキスト', [['text', 'textarea']]],
    ['文字', [['fontSize', 'num', '文字サイズ'], ['lineHeight', 'num', '行間', 0.05], ['textColor', 'color', '文字色'], ['align', ['left', 'center', 'right'], '揃え'], ['valign', ['middle', 'top'], '縦揃え'], ['padding', 'num', '余白']]],
    ['吹き出し', [['x', 'num', 'X'], ['y', 'num', 'Y'], ['w', 'num', '幅'], ['h', 'num', '高さ'], ['tailX', 'num', 'しっぽX'], ['tailY', 'num', 'しっぽY'], ['tailWidth', 'num', 'しっぽ幅'], ['bg', 'color', '背景色'], ['border', 'color', '枠色'], ['borderWidth', 'num', '枠太さ'], ['radius', 'num', '角丸'], ['shadow', 'bool', '影']]],
    ['アニメーション', [['pop', 'bool', 'ポップイン'], ['typewriter', 'bool', 'タイプライター'], ['cps', 'num', '文字/秒'], ['fadeIn', 'num', 'フェードイン', 0.05], ['fadeOut', 'num', 'フェードアウト', 0.05], ['opacity', 'num', '不透明度', 0.05]]],
  ],
  nameplate: [
    ['名札', [['text', 'text', 'テキスト'], ['fontSize', 'num', '文字サイズ'], ['subText', 'text', '2行目'], ['subFontSize', 'num', '2行目サイズ'], ['x', 'num', '中心X'], ['y', 'num', '中心Y'], ['bg', 'color', '背景色'], ['textColor', 'color', '文字色'], ['stroke', 'color', 'フチ色'], ['strokeWidth', 'num', 'フチ太さ'], ['border', 'color', '枠色'], ['borderWidth', 'num', '枠太さ'], ['radius', 'num', '角丸'], ['padX', 'num', '横余白'], ['padY', 'num', '縦余白'], ['shadow', 'bool', '影']]],
    ['不透明度', [['fadeIn', 'num', 'フェードイン', 0.05], ['fadeOut', 'num', 'フェードアウト', 0.05], ['opacity', 'num', '不透明度', 0.05]]],
  ],
  character: [
    ['キャラクター', [['pose', 'pose', 'ポーズ'], ['lipSync', 'lipsync', '口パク音声'], ['speakThreshold', 'num', '発話しきい値', 0.01], ['openThreshold', 'num', '口開きしきい値', 0.01], ['bob', 'bool', '揺れ']]],
    ['トランジション', [['intro', ['none', 'popup'], '登場(起き上がり)'], ['introDelay', 'num', '登場ディレイ', 0.05], ['introDur', 'num', '登場時間', 0.05], ['flipTransition', 'bool', 'ポーズ変化で板返し'], ['flipDur', 'num', '板返し時間', 0.02]]],
    ['モーション', [['x', 'num', '位置X(体の中心)'], ['y', 'num', '位置Y(カット位置)'], ['scale', 'num', 'スケール', 0.01], ['flip', 'bool', '左右反転'], ['cropBottom', 'num', '腰カット(素材px)'], ['fadeIn', 'num', 'フェードイン', 0.05], ['fadeOut', 'num', 'フェードアウト', 0.05], ['opacity', 'num', '不透明度', 0.05]]],
  ],
  background: [
    ['タイル背景', [['colorA', 'color', 'タイル色A'], ['colorB', 'color', 'タイル色B'], ['tile', 'num', 'タイルサイズ'], ['tileRadius', 'num', 'タイル角丸'], ['speed', 'num', '速度(px/秒)'], ['angle', 'num', '流れる向き(度)'], ['fadeIn', 'num', 'フェードイン', 0.05], ['fadeOut', 'num', 'フェードアウト', 0.05]]],
  ],
  text: [
    ['テキスト', [['text', 'textarea'], ['fontSize', 'num', '文字サイズ'], ['x', 'num', 'X'], ['y', 'num', 'Y'], ['align', ['center', 'left', 'right'], '揃え'], ['color', 'color', '文字色'], ['stroke', 'color', 'フチ色'], ['strokeWidth', 'num', 'フチ太さ'], ['fadeIn', 'num', 'フェードイン', 0.05], ['fadeOut', 'num', 'フェードアウト', 0.05], ['opacity', 'num', '不透明度', 0.05]]],
  ],
  solid: [['単色', [['color', 'color', '色'], ['fadeIn', 'num', 'フェードイン', 0.05], ['fadeOut', 'num', 'フェードアウト', 0.05], ['opacity', 'num', '不透明度', 0.05]]]],
  image: [['画像', [['asset', 'imageasset', '素材'], ['x', 'num', '中心X'], ['y', 'num', '中心Y'], ['scale', 'num', 'スケール', 0.01], ['fadeIn', 'num', 'フェードイン', 0.05], ['fadeOut', 'num', 'フェードアウト', 0.05], ['opacity', 'num', '不透明度', 0.05]]]],
  audio: [['オーディオ', [['asset', 'audioasset', '素材'], ['gain', 'num', 'ゲイン', 0.05], ['offset', 'num', 'ソースIn点(秒)', 0.01], ['fadeIn', 'num', 'フェードイン', 0.05], ['fadeOut', 'num', 'フェードアウト', 0.05]]]],
};
const PROP_DEFAULTS = { lineHeight: 1.4, padding: 36, radius: 44, borderWidth: 8, tailWidth: 70, bg: '#ffffff', textColor: '#3a3a3a', align: 'left', valign: 'middle', pop: true, shadow: true, opacity: 1, fadeIn: 0, fadeOut: 0, cps: 14, intro: 'none', introDelay: 0, introDur: 0.55, flipTransition: true, flipDur: 0.18, subText: '', speakThreshold: 0.1, openThreshold: 0.22, bob: true, scale: 1, strokeWidth: 10, stroke: '#000000', padX: 34, padY: 10, border: '#ffffff', tileRadius: 0, gain: 1, offset: 0 };
const typeDefaults = { nameplate: { radius: 18, borderWidth: 5, textColor: '#ffffff', strokeWidth: 10 }, text: { strokeWidth: 14 }, character: { scale: 1.25, cropBottom: 560 } };
function propVal(c, k) {
  const v = c.props[k];
  if (v !== undefined) return v;
  return typeDefaults[c.type]?.[k] ?? PROP_DEFAULTS[k];
}
function renderInspector() {
  const body = $('#inspBody');
  const s = S.sel && findClip(S.sel);
  if (!s) { body.innerHTML = `<div class="muted pad">クリップを選択してください。<br><br>ショートカット:<br>Space 再生/停止 · ←/→ 1フレーム · S 分割 · C レーザー · V 選択 · Delete 削除 · Ctrl+D 複製 · Ctrl+C/V コピー/貼り付け · Ctrl+Z 元に戻す · I/O イン/アウト · M 吹き出し結合 · Ctrl+ホイール ズーム</div>`; return; }
  const { c, tr } = s;
  const ty = R.CLIP_TYPES[c.type];
  let h = `<div class="isec"><h4>${esc(ty?.label || c.type)} <span class="muted">· ${esc(tr.name)}</span></h4>
    <div class="irow"><label>名前</label><input type="text" data-c="name" value="${esc(c.name)}"></div>
    <div class="irow"><label>開始 / 長さ</label><div class="pair"><input type="number" step="0.01" data-c="start" value="${c.start}"><input type="number" step="0.01" data-c="dur" value="${c.dur}"></div></div></div>`;
  for (const [title, fields] of FIELDS[c.type] || []) {
    h += `<div class="isec"><h4>${esc(title)}</h4>`;
    for (const [k, kind, label, step] of fields) {
      const v = propVal(c, k);
      let input;
      if (kind === 'textarea') input = `<textarea data-k="${k}" rows="3">${esc(v)}</textarea>`;
      else if (kind === 'text') input = `<input type="text" data-k="${k}" value="${esc(v)}">`;
      else if (kind === 'num') input = `<input type="number" data-k="${k}" step="${step || 1}" value="${v ?? ''}">`;
      else if (kind === 'color') input = `<input type="color" data-k="${k}" value="${esc(v || '#000000')}">`;
      else if (kind === 'bool') input = `<input type="checkbox" data-k="${k}" ${v ? 'checked' : ''}>`;
      else if (kind === 'pose') input = `<select data-k="${k}">${Object.entries(R.POSE_FAMILIES).map(([id, f]) => `<option value="${id}" ${id === v ? 'selected' : ''}>${esc(f.label)}</option>`).join('')}</select>`;
      else if (kind === 'lipsync') input = `<select data-k="${k}"><option value="none">なし</option>${P().tracks.filter((t) => t.type === 'audio').map((t) => `<option value="${t.id}" ${t.id === v ? 'selected' : ''}>${esc(trackLabel(t) + ' ' + t.name)}</option>`).join('')}</select>`;
      else if (kind === 'audioasset' || kind === 'imageasset') input = `<select data-k="${k}">${Object.values(P().assets).filter((a) => a.type === (kind === 'audioasset' ? 'audio' : 'image')).map((a) => `<option value="${a.id}" ${a.id === v ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select>`;
      else if (Array.isArray(kind)) input = `<select data-k="${k}">${kind.map((o) => `<option ${o === v ? 'selected' : ''}>${o}</option>`).join('')}</select>`;
      h += kind === 'textarea' ? `<div class="irow" style="grid-template-columns:1fr">${input}</div>` : `<div class="irow"><label>${esc(label)}</label>${input}</div>`;
      if (k === 'text' && c.type === 'bubble' && c.props.originalText != null && c.props.originalText !== c.props.text) {
        h += `<div class="note">元の文字起こし: 「${esc(c.props.originalText)}」 <button data-act="revert">元に戻す</button></div>`;
      }
    }
    h += `</div>`;
  }
  h += `<div class="iactions">`;
  if (c.type !== 'audio') h += `<button data-act="applyTrack" title="テキスト以外の見た目をこのトラックの全クリップへコピー">スタイルをトラック全体に適用</button>`;
  if (c.type === 'bubble') h += `<button data-act="merge">次と結合</button>`;
  h += `<button data-act="dup">複製</button><button data-act="del" class="danger">削除</button></div>`;
  if (c.type === 'character') h += `<div class="note">口パクは指定したオーディオトラックの音量で自動切替（開口/閉口）。ポーズを変えたい区間はクリップを分割(S)してポーズを変更してください。</div>`;
  if (c.type === 'background') h += `<div class="note">向き: 0=右へ, 90=下へ, 135=左下へ(右上→左下), 180=左へ。速度×時間でループ再生します。</div>`;
  body.innerHTML = h;

  body.oninput = body.onchange = (e) => {
    const el = e.target;
    if (!el.dataset.k && !el.dataset.c) return;
    if (e.type === 'input' && (el.type === 'checkbox' || el.tagName === 'SELECT')) return;
    const commit = e.type === 'change';
    if (!inspectorEditing) { pushUndo(); inspectorEditing = true; }
    if (el.dataset.c) {
      const k = el.dataset.c;
      if (k === 'name') c.name = el.value;
      else { const v = parseFloat(el.value); if (!isNaN(v)) c[k] = r3(k === 'dur' ? Math.max(0.04, v) : Math.max(0, v)); }
    } else {
      const k = el.dataset.k;
      let v = el.type === 'checkbox' ? el.checked : el.type === 'number' ? parseFloat(el.value) : el.value;
      if (el.type === 'number' && isNaN(v)) return;
      c.props[k] = v;
    }
    drawMonitor();
    if (commit) { inspectorEditing = false; S.dirty = true; scheduleSave(); renderTimeline(); renderScript(); }
  };
  body.onfocusout = () => { if (inspectorEditing) { inspectorEditing = false; S.dirty = true; scheduleSave(); renderTimeline(); renderScript(); } };
  body.onclick = (e) => {
    const a = e.target.dataset?.act;
    if (!a) return;
    if (a === 'revert') mutate(() => (c.props.text = c.props.originalText));
    if (a === 'merge') mergeSel();
    if (a === 'dup') duplicateSel();
    if (a === 'del') deleteSel();
    if (a === 'applyTrack') {
      const skip = new Set(['text', 'originalText', 'asset', 'offset']);
      mutate(() => { for (const o of tr.clips) if (o !== c && o.type === c.type) for (const [k, v] of Object.entries(c.props)) if (!skip.has(k)) o.props[k] = v; });
      toast(`${tr.clips.length} クリップに適用しました`);
    }
  };
}
let inspectorEditing = false;
function renderInspectorValues() {
  const s = S.sel && findClip(S.sel);
  if (!s) return;
  for (const el of $$('#inspBody [data-k]')) {
    if (document.activeElement === el || el.type === 'checkbox') continue;
    const v = s.c.props[el.dataset.k];
    if (v !== undefined && el.type === 'number') el.value = v;
  }
}

// ---------------- left panel: script / bin / export ----------------
function renderScript() {
  const el = $('#tab-script');
  if (!P()) { el.innerHTML = ''; return; }
  const rows = [];
  for (const tr of P().tracks) for (const c of tr.clips) if (c.type === 'bubble') rows.push({ c, tr });
  rows.sort((a, b) => a.c.start - b.c.start);
  const filter = renderScript.filter || 'all';
  const shown = rows.filter(({ c }) => filter === 'all' || (filter === 'edited' ? c.props.originalText != null && c.props.text !== c.props.originalText : (c.props.speaker || '') === filter));
  el.innerHTML = `<div class="scripttools"><select id="scriptFilter">
      <option value="all">すべて (${rows.length})</option><option value="user">User のみ</option><option value="ai">AI のみ</option><option value="edited">修正済み</option></select>
      <span class="muted small">テキストを直接編集すると吹き出しに反映されます（誤字修正用）</span></div>` +
    shown.map(({ c, tr }) => {
      const col = c.props.border || '#666';
      const edited = c.props.originalText != null && c.props.text !== c.props.originalText;
      return `<div class="scriptrow ${c.id === S.sel ? 'sel' : ''}" data-id="${c.id}">
        <div class="meta" data-seek="${c.start}"><b style="background:${esc(col)}">${c.props.speaker === 'ai' ? 'AI' : c.props.speaker === 'user' ? 'User' : esc(tr.name.slice(0, 6))}</b><br>${fmtS(c.start)}</div>
        <div><textarea data-id="${c.id}" rows="1">${esc(c.props.text)}</textarea>
        ${edited ? `<div class="orig">元: ${esc(c.props.originalText)} <button data-revert="${c.id}">戻す</button></div>` : ''}</div></div>`;
    }).join('');
  $('#scriptFilter').value = filter;
  $('#scriptFilter').onchange = (e) => { renderScript.filter = e.target.value; renderScript(); };
  for (const ta of $$('textarea', el)) {
    ta.style.height = 'auto'; ta.style.height = Math.max(34, ta.scrollHeight + 2) + 'px';
    let started = false;
    ta.oninput = () => {
      const f = findClip(ta.dataset.id); if (!f) return;
      if (!started) { pushUndo(); started = true; }
      f.c.props.text = ta.value;
      ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 2 + 'px';
      if (S.t < f.c.start || S.t >= f.c.start + f.c.dur) S.t = f.c.start + Math.min(0.3, f.c.dur / 2);
      drawMonitor(); updatePlayhead();
    };
    ta.onchange = () => { started = false; S.dirty = true; scheduleSave(); renderTimeline(); if (S.sel === ta.dataset.id) renderInspector(); renderScript(); };
    ta.onfocus = () => { const f = findClip(ta.dataset.id); if (f && S.sel !== f.c.id) { S.sel = f.c.id; seek(f.c.start + Math.min(0.3, f.c.dur / 2), false); renderTimeline(); renderInspector(); renderScriptSel(); } };
  }
  el.onclick = (e) => {
    const sk = e.target.closest('[data-seek]');
    if (sk) { const id = sk.closest('.scriptrow').dataset.id; select(id); seek(+sk.dataset.seek + 0.05, false); }
    const rv = e.target.dataset?.revert;
    if (rv) { const f = findClip(rv); mutate(() => (f.c.props.text = f.c.props.originalText)); }
  };
}
function renderScriptSel() { for (const r of $$('#tab-script .scriptrow')) r.classList.toggle('sel', r.dataset.id === S.sel); }
function highlightScript() {
  for (const r of $$('#tab-script .scriptrow')) {
    const f = findClip(r.dataset.id);
    r.classList.toggle('now', !!f && S.t >= f.c.start && S.t < f.c.start + f.c.dur);
  }
}
function renderBin() {
  const el = $('#tab-bin');
  if (!P()) { el.innerHTML = ''; return; }
  const assets = Object.values(P().assets);
  el.innerHTML = `
    <div class="binsec"><h4>クリップを追加（再生ヘッド位置）</h4><div class="btngrid">
      <button data-add="bubble">💬 吹き出し</button><button data-add="text">🅣 テロップ</button>
      <button data-add="nameplate">🏷 名札</button><button data-add="character">🧍 キャラ</button>
      <button data-add="background">▦ タイル背景</button><button data-add="solid">■ 暗転/単色</button></div></div>
    <div class="binsec"><h4>素材</h4>
      ${assets.map((a) => `<div class="binitem"><span>${a.type === 'audio' ? '🔊' : '🖼'}</span><span class="nm" title="${esc(a.note || '')}">${esc(a.name)}</span><span class="muted small">${a.duration ? fmtS(a.duration) : a.width ? a.width + '×' + a.height : ''}</span><button data-place="${a.id}" title="再生ヘッド位置に配置">＋</button></div>`).join('')}
      <div style="margin-top:8px"><label class="small"><input type="file" id="upload" accept="audio/*,image/*" style="width:100%"></label></div></div>
    <div class="binsec"><h4>キャラクター ポーズ（選択中のキャラに適用）</h4><div class="poses">
      ${Object.entries(R.POSE_FAMILIES).map(([id, f]) => `<figure data-pose="${id}"><img src="${API}/public/characters/${f.open}.webp"><figcaption>${esc(f.label)}</figcaption></figure>`).join('')}</div></div>
    <div class="binsec"><h4>ソース</h4><div class="small muted">${esc(P().source?.kind || '')} ${esc(P().source?.conversationId || '')}<br>${esc(P().source?.title || '')}</div>
      <div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap">${P().source?.kind === 'array-chat' ? '<button id="btnRefreshConv" title="会話ログサーバー側で音声を作り直した後に使う">変換音声を再取得</button>' : ''}<button id="btnDupProj">プロジェクトを複製</button><button id="btnHistory">保存履歴…</button></div></div>`;
  el.onclick = (e) => {
    const t = e.target.closest('[data-add]')?.dataset.add;
    if (t) addClip(t);
    const pl = e.target.closest('[data-place]')?.dataset.place;
    if (pl) { const a = P().assets[pl]; addClip(a.type === 'audio' ? 'audio' : 'image', { name: a.name, dur: a.duration || 5, props: { asset: a.id } }); }
    const pose = e.target.closest('[data-pose]')?.dataset.pose;
    if (pose) {
      const s = S.sel && findClip(S.sel);
      if (!s || s.c.type !== 'character') return toast('キャラクタークリップを選択してください');
      mutate(() => (s.c.props.pose = pose));
    }
    if (e.target.id === 'btnDupProj') duplicateProject();
    if (e.target.id === 'btnRefreshConv') refreshConverted();
    if (e.target.id === 'btnHistory') showHistory();
  };
  $('#upload').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    toast('アップロード中…');
    try {
      await save();
      const a = await api(`/api/projects/${P().id}/assets`, { method: 'POST', headers: { 'X-File-Name': encodeURIComponent(f.name), 'Content-Type': f.type || 'application/octet-stream' }, body: f });
      P().assets[a.id] = a;
      await syncUpdated();
      await loadProjectAssets();
      renderBin();
      toast('追加しました: ' + a.name);
    } catch (err) { toast(err.message, true); }
  };
}
async function refreshConverted() {
  toast('会話ログサーバーから音声を再取得中…');
  try {
    await save();
    const a = await api(`/api/projects/${P().id}/refresh-converted`, { method: 'POST' });
    P().assets[a.id] = a;
    await syncUpdated();
    delete S.buffers[a.id];
    await loadProjectAssets();
    renderAll();
    toast('変換音声を更新しました');
  } catch (e) { toast(e.message, true); }
}
async function duplicateProject() {
  await save();
  const p = await api(`/api/projects/${P().id}/duplicate`, { method: 'POST' });
  await openProject(p.id);
}
async function showHistory() {
  const list = await api(`/api/projects/${P().id}/history`);
  modal(`<h3>保存履歴</h3><div class="list">${list.map((h) => `<div class="row"><span class="nm">${new Date(h.time).toLocaleString('ja-JP')}</span><button data-h="${h.id}">この版に戻す</button></div>`).join('') || '<div class="row muted">履歴なし</div>'}</div><div style="text-align:right;margin-top:12px"><button data-close>閉じる</button></div>`, async (e) => {
    const id = e.target.dataset.h;
    if (!id) return;
    const old = await api(`/api/projects/${P().id}/history/${id}`);
    pushUndo();
    Object.assign(P(), { tracks: old.tracks, name: old.name });
    closeModal();
    changed();
    toast('復元しました（Ctrl+Z で取り消し可）');
  });
}

let jobPoll = null;
async function renderExportTab() {
  const el = $('#tab-export');
  if (!P()) { el.innerHTML = ''; return; }
  let renders = [], health = {};
  try { [renders, health] = await Promise.all([api(`/api/projects/${P().id}/renders`), api('/api/health')]); } catch (e) { el.innerHTML = `<div class="pad">${esc(e.message)}</div>`; return; }
  const io = S.inT != null || S.outT != null;
  el.innerHTML = `<div class="binsec"><h4>書き出し（バックエンド / ${health.nvenc ? 'NVENC h264' : 'libx264'}）</h4>
      <div class="small muted">${P().width}×${P().height} ${P().fps}fps · ${fmtS(duration())}</div>
      <div style="display:flex;gap:6px;margin-top:8px;flex-wrap:wrap"><button class="primary" data-r="all">全体を書き出し</button><button data-r="io" ${io ? '' : 'disabled'}>イン〜アウトを書き出し</button></div>
      <div id="jobBox"></div></div>
    ${renders.map((r) => `<div class="renderitem"><div><b>${esc(r.file)}</b> <span class="muted small">${(r.size / 1e6).toFixed(1)} MB · ${new Date(r.time).toLocaleString('ja-JP')}</span></div>
      <video controls preload="none" src="${API}${r.url}"></video>
      <div class="actions"><a href="${API}${r.url}?download=1" download>⬇ ダウンロード</a><span class="spacer"></span><button data-delr="${esc(r.file)}" class="danger">削除</button></div></div>`).join('')}`;
  el.onclick = async (e) => {
    const r = e.target.dataset.r;
    if (r) startExport(r === 'io');
    const d = e.target.dataset.delr;
    if (d && confirm(d + ' を削除しますか？')) { await api(`/api/projects/${P().id}/renders/${d}`, { method: 'DELETE' }); renderExportTab(); }
  };
  const jobs = await api('/api/jobs');
  const running = jobs.find((j) => j.status === 'running' && j.projectId === P().id);
  if (running) pollJob(running.id);
}
async function startExport(range) {
  if (!P()) return;
  stop();
  try {
    if (S.dirty) await save();
    const body = {};
    if (range) body.range = [S.inT ?? 0, S.outT ?? duration()];
    const job = await api(`/api/projects/${P().id}/render`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    updateSaveState();
    switchTab('export');
    pollJob(job.id);
  } catch (e) { toast('書き出し開始に失敗: ' + e.message, true); }
}
function pollJob(id) {
  clearInterval(jobPoll);
  const tick = async () => {
    let j;
    try { j = await api(`/api/jobs/${id}`); } catch { return; }
    const box = $('#jobBox');
    if (box) box.innerHTML = `<div class="progress"><div style="width:${(j.progress * 100).toFixed(1)}%"></div></div>
      <div class="small">${j.status === 'running' ? `レンダリング中 ${j.frame}/${j.frames} フレーム · ${j.fps.toFixed(1)} fps` : j.status === 'done' ? `完了 (${j.seconds?.toFixed(1)} 秒, ${j.codec})` : esc(j.status + ' ' + (j.error || ''))}
      ${j.status === 'running' ? ` <button data-cancel="${j.id}">中止</button>` : ''}</div>`;
    const cb = box && $('[data-cancel]', box);
    if (cb) cb.onclick = () => api(`/api/jobs/${id}/cancel`, { method: 'POST' });
    if (j.status !== 'running') {
      clearInterval(jobPoll);
      if (j.status === 'done') { toast('書き出し完了: ' + j.file); renderExportTab(); }
      else if (j.status === 'error') toast('書き出し失敗: ' + j.error, true);
    }
  };
  tick();
  jobPoll = setInterval(tick, 1000);
}
function switchTab(name) {
  for (const b of $$('.tabs button')) b.classList.toggle('active', b.dataset.tab === name);
  for (const t of $$('.tabbody')) t.classList.toggle('hidden', t.id !== 'tab-' + name);
  if (name === 'export') renderExportTab();
  if (name === 'ai') renderAiTab();
}
$$('.tabs button').forEach((b) => (b.onclick = () => switchTab(b.dataset.tab)));

// ---------------- modal: projects ----------------
function modal(html, onclick) {
  $('#modalBox').innerHTML = html;
  $('#modal').classList.remove('hidden');
  $('#modalBox').onclick = (e) => { if (e.target.dataset.close != null) closeModal(); else onclick && onclick(e); };
}
function closeModal() { $('#modal').classList.add('hidden'); }
$('#modal').addEventListener('pointerdown', (e) => { if (e.target.id === 'modal' && P()) closeModal(); });
async function showProjects() {
  let projects = [], health = {};
  try { [projects, health] = await Promise.all([api('/api/projects'), api('/api/health')]); } catch (e) { return showSettings('バックエンドに接続できません: ' + e.message); }
  modal(`<h3>プロジェクト</h3>
    <div class="list">${projects.map((p) => `<div class="row"><div class="nm">${esc(p.name)}<div class="sub">${esc(p.source || '')} · ${fmtS(p.duration || 0)} · 更新 ${new Date(p.updated).toLocaleString('ja-JP')}</div></div>
      <button data-open="${p.id}" class="primary">開く</button><button data-delp="${p.id}" class="danger">削除</button></div>`).join('') || '<div class="row muted">まだプロジェクトがありません</div>'}</div>
    <h4>新規プロジェクト</h4>
    <div style="display:flex;gap:6px;align-items:center"><input id="newName" placeholder="名前" style="flex:1">
      <select id="newSize"><option value="1920x1080">1920×1080</option><option value="1080x1920">1080×1920 (縦)</option><option value="1280x720">1280×720</option></select>
      <input id="newDur" type="number" min="1" value="30" style="width:70px" title="長さ(秒)"><span class="small muted">秒</span><button id="newCreate" class="primary">作成</button></div>
    ${health.conversationImport ? `<h4>会話ログからインポート</h4>
    <div style="display:flex;gap:6px"><input id="convQ" placeholder="会話ID / キーワード" style="flex:1"><button id="convSearch">検索</button></div>
    <div style="display:grid;grid-template-columns:auto 1fr 1fr;gap:4px 6px;margin-top:6px;align-items:center" class="small">
      <span class="muted">AI 側</span><input id="spkAiName" placeholder="名札 (既定: AI)"><input id="spkAiSub" placeholder="名札2行目 (任意)">
      <span class="muted">User 側</span><input id="spkUserName" placeholder="名札 (既定: User)"><input id="spkUserSub" placeholder="名札2行目 (任意)"></div>
    <div class="list" id="convList" style="margin-top:8px"><div class="row muted">検索してください</div></div>` : ''}
    <div style="text-align:right;margin-top:12px">${P() ? '<button data-close>閉じる</button>' : ''}</div>`, async (e) => {
    const o = e.target.dataset.open;
    if (o) { closeModal(); await openProject(o); }
    const d = e.target.dataset.delp;
    if (d && confirm('プロジェクトを削除しますか？（書き出し済み動画も削除されます）')) { await api(`/api/projects/${d}`, { method: 'DELETE' }); if (P()?.id === d) S.project = null; showProjects(); }
    if (e.target.id === 'newCreate') {
      const [width, height] = $('#newSize').value.split('x').map(Number);
      try {
        const p = await api('/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: $('#newName').value.trim() || '新規プロジェクト', width, height, fps: 30, duration: +$('#newDur').value || 30 }) });
        closeModal(); await openProject(p.id);
      } catch (err) { toast(err.message, true); }
    }
    const imp = e.target.dataset.imp;
    if (imp) {
      e.target.disabled = true; e.target.textContent = 'インポート中…';
      const sp = (n, sub) => ({ ...($(n).value.trim() && { name: $(n).value.trim() }), ...($(sub).value.trim() && { subText: $(sub).value.trim() }) });
      const speakers = { model: sp('#spkAiName', '#spkAiSub'), user: sp('#spkUserName', '#spkUserSub') };
      try { const p = await api('/api/projects/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ conversationId: imp, speakers }) }); closeModal(); await openProject(p.id); }
      catch (err) { toast(err.message, true); e.target.disabled = false; e.target.textContent = 'インポート'; }
    }
    if (e.target.id === 'convSearch') searchConv();
  });
  const searchConv = async () => {
    const list = $('#convList');
    list.innerHTML = '<div class="row muted">検索中…</div>';
    try {
      const rows = await api('/api/conversations?q=' + encodeURIComponent($('#convQ').value.trim()));
      list.innerHTML = rows.slice(0, 50).map((c) => `<div class="row"><div class="nm">${esc(c.title)} <span class="sub">${esc(c.short_id)} · ${fmtS(c.duration || 0)} · ${esc(c.contact_name || '')}</span><div class="sub">${esc(c.first_user_line || '')}</div></div>
        ${c.has_converted ? `<button data-imp="${esc(c.id)}">インポート</button>` : '<span class="sub">変換版なし</span>'}</div>`).join('') || '<div class="row muted">該当なし</div>';
    } catch (err) { list.innerHTML = `<div class="row">${esc(err.message)}</div>`; }
  };
  if ($('#convQ')) $('#convQ').onkeydown = (e) => { if (e.key === 'Enter') searchConv(); };
}
function showSettings(msg = '') {
  modal(`<h3>接続設定</h3>${msg ? `<p style="color:#ff8b8e">${esc(msg)}</p>` : ''}
    <div class="irow" style="grid-template-columns:140px 1fr"><label>バックエンドURL</label><input id="apiUrl" value="${esc(API)}"></div>
    <p class="small muted">描画・エンコードはバックエンド（server/）で実行します。既定値: ${esc(DEFAULT_API)}（空にすると既定値に戻ります）</p>
    <div style="text-align:right;margin-top:12px"><button data-close>閉じる</button> <button id="apiSave" class="primary">保存して再読込</button></div>`, (e) => {
    if (e.target.id === 'apiSave') {
      const v = $('#apiUrl').value.trim();
      if (v && v !== DEFAULT_API) localStorage.setItem(LS.api, v); else localStorage.removeItem(LS.api);
      location.reload();
    }
  });
}

// ---------------- AI (PlugTray agent sessions) ----------------
// When opened inside PlugTray (/apps/video-editor/), requests go to a PlugTray agent session on the same
// origin. The agent edits the project through the backend API (see /skills/SKILL.md); the editor picks
// the changes up through the external-edit polling above.
const AIS = { csrf: null, providers: null, session: null, status: '', approvals: 0, sig: '', timer: 0, busy: false };
const inPlugTray = /\/apps\/[^/]+\//.test(location.pathname);
async function pt(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.method && opts.method !== 'GET') {
    if (!AIS.csrf) AIS.csrf = await fetch('/api/auth/me', { credentials: 'same-origin' }).then((r) => r.json()).then((d) => d.csrfToken).catch(() => null);
    if (AIS.csrf) headers['x-csrf-token'] = AIS.csrf;
    if (opts.body) headers['Content-Type'] = 'application/json';
  }
  const r = await fetch(path, { ...opts, headers, credentials: 'same-origin' });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || d.message || r.statusText);
  return d;
}
const aiStore = () => { try { return JSON.parse(localStorage.getItem(LS.ai) || '{}'); } catch { return {}; } };
const aiSave = (patch) => localStorage.setItem(LS.ai, JSON.stringify({ ...aiStore(), ...patch }));
function aiEditorState() {
  const sel = S.sel && findClip(S.sel);
  const parts = [`再生ヘッド ${S.t.toFixed(2)} 秒`];
  if (sel) parts.push(`選択中のクリップ ${sel.c.id}（${sel.c.type}「${sel.c.name || ''}」, トラック ${sel.tr.id}）`);
  if (S.inT != null || S.outT != null) parts.push(`イン/アウト ${r3(S.inT ?? 0)}〜${r3(S.outT ?? duration())} 秒`);
  return parts.join(' / ');
}
function aiPrompt(text) {
  return [
    'あなたは動画編集プラグイン「Video Editor」で、ユーザーと一緒に動画を編集しています。',
    `- バックエンド: ${API}`,
    `- プロジェクト: ${P().id}（${P().name}）`,
    `- 手順と API: まず ${API}/skills/SKILL.md を読んでください。プロジェクトはこの HTTP API で編集します（エディタに自動で反映されます）。`,
    `- エディタの状態: ${aiEditorState()}`,
    '- 変更後は frame.png で見た目を確認し、変えた内容を短く報告してください。書き出し(render)は依頼されたときだけ行います。',
    '',
    '---',
    text,
  ].join('\n');
}
const AI_MARK = '\n---\n';
function renderAiTab() {
  const el = $('#tab-ai');
  if (!P()) { el.innerHTML = ''; return; }
  const cur = aiStore();
  const prov = AIS.providers || [];
  el.innerHTML = `
    <div class="aihead">
      ${inPlugTray ? `<select id="aiProvider" title="エージェント">${prov.map((p) => `<option value="${esc(p.id)}" ${p.id === cur.provider ? 'selected' : ''} ${p.health?.available === false ? 'disabled' : ''}>${esc(p.profile?.icon || '')} ${esc(p.profile?.displayName || p.label || p.id)}</option>`).join('') || '<option>（読み込み中）</option>'}</select>
      <button id="aiNew" title="新しい会話を始める">＋ 新しい会話</button>` : ''}
      <span id="aiStatus" class="aistatus"></span>
    </div>
    <div id="aiLog" class="ailog">${inPlugTray ? '<div class="muted small">編集したい内容を書いて送信すると、AI エージェントがこのプロジェクトを直接編集します。変更はタイムラインに自動で反映され、Ctrl+Z で取り消せます。</div>' : '<div class="muted small">PlugTray の Apps から開くと、ここから AI エージェントに編集を依頼できます。PlugTray の外では、下の「依頼文をコピー」を任意のエージェントに渡してください。</div>'}</div>
    ${inPlugTray ? `<div class="aiinput"><textarea id="aiText" placeholder="例: 2つ目の吹き出しを0.5秒早く出して、文字を少し大きく (Ctrl+Enter で送信)"></textarea><button id="aiSend" class="primary">送信</button></div>` : ''}
    <div class="aifoot"><button id="aiCopy" title="エージェント向けの依頼文（API の場所とプロジェクト ID 入り）をコピー">依頼文をコピー</button> <a href="${esc(API)}/skills/SKILL.md" target="_blank" rel="noopener" style="color:var(--accent2)">SKILL.md</a></div>`;
  el.onclick = async (e) => {
    if (e.target.id === 'aiSend') aiSend();
    if (e.target.id === 'aiNew') { aiSave({ [P().id]: null }); AIS.session = null; AIS.sig = ''; renderAiTab(); }
    if (e.target.id === 'aiCopy') {
      const t = aiPrompt($('#aiText')?.value.trim() || '（ここに依頼内容）');
      try { await navigator.clipboard.writeText(t); toast('依頼文をコピーしました'); } catch { prompt('コピーしてください', t); }
    }
  };
  el.onchange = (e) => { if (e.target.id === 'aiProvider') aiSave({ provider: e.target.value }); };
  const ta = $('#aiText');
  if (ta) ta.onkeydown = (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); aiSend(); } };
  if (inPlugTray && !AIS.providers) {
    pt('/api/providers').then((d) => { AIS.providers = d.providers || []; if (!aiStore().provider && AIS.providers[0]) aiSave({ provider: AIS.providers[0].id }); renderAiTab(); })
      .catch((err) => { AIS.providers = []; $('#aiStatus').textContent = 'PlugTray API に接続できません: ' + err.message; });
  }
  AIS.session = cur[P().id] || null;
  AIS.sig = '';
  aiPoll();
}
async function aiSend() {
  const ta = $('#aiText');
  const text = ta.value.trim();
  if (!text || AIS.busy) return;
  AIS.busy = true; $('#aiSend').disabled = true;
  try {
    if (S.dirty) await save();
    if (!AIS.session) {
      const provider = $('#aiProvider')?.value || aiStore().provider;
      const body = { provider, initialMessage: aiPrompt(text) };
      if (qs.get('ws')) body.workspaceId = qs.get('ws');
      const d = await pt('/api/sessions', { method: 'POST', body: JSON.stringify(body) });
      AIS.session = (d.session || d).id;
      aiSave({ [P().id]: AIS.session });
    } else {
      await pt(`/api/sessions/${AIS.session}/messages`, { method: 'POST', body: JSON.stringify({ content: `[エディタの状態] ${aiEditorState()}${AI_MARK}${text}` }) });
    }
    ta.value = '';
    AIS.sig = '';
    aiPoll();
  } catch (err) { toast('AI への送信に失敗: ' + err.message, true); }
  AIS.busy = false; if ($('#aiSend')) $('#aiSend').disabled = false;
}
async function aiPoll() {
  clearTimeout(AIS.timer);
  if (!inPlugTray || !P()) return;
  const visible = !$('#tab-ai').classList.contains('hidden');
  if (AIS.session) {
    try {
      const [st, msgs] = await Promise.all([pt(`/api/sessions/${AIS.session}`), visible ? pt(`/api/sessions/${AIS.session}/messages`) : null]);
      const ses = st.session || st;
      AIS.status = ses.status; AIS.approvals = ses.pendingApprovals || 0;
      $('#aiBadge').classList.toggle('hidden', !(ses.status === 'running'));
      const stEl = $('#aiStatus');
      if (stEl) {
        stEl.className = 'aistatus' + (AIS.approvals ? ' warn' : ses.status === 'running' ? ' run' : '');
        stEl.textContent = AIS.approvals ? `承認待ち ${AIS.approvals} 件 — PlugTray のセッション画面で確認してください` : ses.status === 'running' ? '作業中…' : '';
      }
      if (msgs) aiRenderLog([...(msgs.messages || []), ...(msgs.liveMessages || [])]);
      AIS.timer = setTimeout(aiPoll, ses.status === 'running' ? 2000 : visible ? 5000 : 15000);
      return;
    } catch (err) {
      if (/not found/i.test(err.message)) { aiSave({ [P().id]: null }); AIS.session = null; }
    }
  }
  $('#aiBadge').classList.add('hidden');
}
function aiRenderLog(list) {
  const log = $('#aiLog');
  if (!log) return;
  const sig = list.length + ':' + (list[list.length - 1]?.updatedAt || '') + ':' + (list[list.length - 1]?.content || '').length;
  if (sig === AIS.sig) return;
  AIS.sig = sig;
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  log.innerHTML = list.map((m) => {
    if (m.role === 'user' && m.kind === 'message') {
      const c = m.content || '';
      const i = c.lastIndexOf(AI_MARK);
      return `<div class="aimsg user">${esc(i >= 0 ? c.slice(i + AI_MARK.length) : c)}</div>`;
    }
    if (m.role === 'assistant' && m.kind === 'message') return `<div class="aimsg assistant">${esc(m.content)}</div>`;
    if (m.kind === 'tool') return `<div class="aimsg tool" title="${esc(m.data?.title || m.content)}">⚙ ${esc((m.data?.name ? m.data.name + ': ' : '') + (m.data?.title || m.content || '').slice(0, 140))}</div>`;
    return '';
  }).join('');
  if (atBottom) log.scrollTop = log.scrollHeight;
}
function aiPanelPoke() { if (AIS.session) { AIS.sig = ''; aiPoll(); } }

// ---------------- global wiring ----------------
function renderAll() {
  if (!P()) return;
  renderTimeline(); renderInspector(); drawMonitor(); renderScript(); renderBin();
  if ($('#projName') !== document.activeElement) $('#projName').value = P().name;
}
$('#btnProjects').onclick = showProjects;
$('#btnSettings').onclick = () => showSettings();
$('#btnPlay').onclick = () => (S.playing ? stop() : play());
$('#btnStart').onclick = () => seek(0);
$('#btnEnd').onclick = () => seek(duration());
$('#btnPrevF').onclick = () => seek(S.t - frameDur(), false);
$('#btnNextF').onclick = () => seek(S.t + frameDur(), false);
$('#btnIn').onclick = () => { S.inT = S.t; renderTimeline(); };
$('#btnOut').onclick = () => { S.outT = S.t; renderTimeline(); };
$('#btnClearIO').onclick = () => { S.inT = S.outT = null; renderTimeline(); };
$('#btnUndo').onclick = undo;
$('#btnRedo').onclick = redo;
$('#btnSplit').onclick = splitAtPlayhead;
$('#btnMerge').onclick = mergeSel;
$('#btnDup').onclick = duplicateSel;
$('#btnDel').onclick = deleteSel;
$('#btnExport').onclick = () => startExport(false);
$('#btnFit').onclick = () => { fitZoom(); renderTimeline(); };
$('#optSnap').onchange = (e) => (S.snap = e.target.checked);
$('#optHalf').onchange = (e) => { S.half = e.target.checked; drawMonitor(); };
$('#optSafe').onchange = () => layoutOverlay();
$('#zoom').oninput = (e) => {
  const mid = scrollEl.scrollLeft + scrollEl.clientWidth / 2, tAt = tOf(mid);
  S.pps = +e.target.value; renderTimeline(); scrollEl.scrollLeft = xOf(tAt) - scrollEl.clientWidth / 2;
};
$('#btnAddV').onclick = () => mutate(() => P().tracks.unshift({ id: uid('t_'), name: 'ビデオ', type: 'video', clips: [] }));
$('#btnAddA').onclick = () => mutate(() => P().tracks.push({ id: uid('t_'), name: 'オーディオ', type: 'audio', clips: [] }));
$('#projName').onchange = (e) => mutate(() => (P().name = e.target.value));
function setTool(t) {
  S.tool = t;
  for (const b of $$('.tool')) b.classList.toggle('active', b.dataset.tool === t);
  $('#timeline').classList.toggle('razor', t === 'razor');
}
$$('.tool').forEach((b) => (b.onclick = () => setTool(b.dataset.tool)));
window.addEventListener('resize', () => { drawRuler(); layoutOverlay(); });
window.addEventListener('beforeunload', (e) => { if (S.dirty) { save(); e.preventDefault(); } });

document.addEventListener('keydown', (e) => {
  if (!P()) return;
  const tag = document.activeElement?.tagName;
  const typing = tag === 'TEXTAREA' || (tag === 'INPUT' && !['checkbox', 'range', 'color'].includes(document.activeElement.type)) || tag === 'SELECT';
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); S.dirty = true; save(); return; }
  if (typing) return;
  if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
  if (mod && e.key.toLowerCase() === 'd') { e.preventDefault(); duplicateSel(); return; }
  if (mod && e.key.toLowerCase() === 'c') { const s = S.sel && findClip(S.sel); if (s) { clipboard = { clip: JSON.parse(JSON.stringify(s.c)), track: s.tr.id }; toast('コピーしました'); } return; }
  if (mod && e.key.toLowerCase() === 'v') {
    if (!clipboard) return;
    const tr = P().tracks.find((t) => t.id === clipboard.track) || P().tracks.find((t) => t.type === (clipboard.clip.type === 'audio' ? 'audio' : 'video'));
    if (!tr || tr.locked) return;
    mutate(() => { const n = JSON.parse(JSON.stringify(clipboard.clip)); n.id = uid('c_'); n.start = r3(S.t); overwrite(tr, n.start, n.start + n.dur); tr.clips.push(n); tr.clips.sort((a, b) => a.start - b.start); S.sel = n.id; });
    return;
  }
  if (mod && e.key.toLowerCase() === 'k') { e.preventDefault(); splitAtPlayhead(); return; }
  switch (e.key) {
    case ' ': e.preventDefault(); S.playing ? stop() : play(); break;
    case 'ArrowLeft': e.preventDefault(); seek(S.t - (e.shiftKey ? 1 : frameDur()), false); break;
    case 'ArrowRight': e.preventDefault(); seek(S.t + (e.shiftKey ? 1 : frameDur()), false); break;
    case 'Home': seek(0); break;
    case 'End': seek(duration()); break;
    case 'Delete': case 'Backspace': e.preventDefault(); deleteSel(); break;
    case 's': case 'S': splitAtPlayhead(); break;
    case 'c': case 'C': setTool('razor'); break;
    case 'v': case 'V': setTool('select'); break;
    case 'm': case 'M': mergeSel(); break;
    case 'i': case 'I': S.inT = S.t; renderTimeline(); break;
    case 'o': case 'O': S.outT = S.t; renderTimeline(); break;
    case '\\': fitZoom(); renderTimeline(); break;
    case 'Escape': select(null); break;
    case 'ArrowUp': case 'ArrowDown': {
      // jump to previous / next edit point
      e.preventDefault();
      const pts = [...new Set(allClips().flatMap(({ c }) => [c.start, c.start + c.dur]))].sort((a, b) => a - b);
      const t = e.key === 'ArrowUp' ? [...pts].reverse().find((p) => p < S.t - 1e-3) : pts.find((p) => p > S.t + 1e-3);
      if (t != null) seek(t, false);
      break;
    }
  }
});

// timeline height resize (drag the top border)
(() => {
  const panel = $('#timelinePanel');
  const grip = document.createElement('div');
  grip.id = 'tlResize';
  panel.prepend(grip);
  grip.addEventListener('pointerdown', (e) => {
    grip.setPointerCapture(e.pointerId);
    const y0 = e.clientY, h0 = panel.getBoundingClientRect().height;
    const mv = (ev) => { document.documentElement.style.setProperty('--tlh', clamp(h0 - (ev.clientY - y0), 160, window.innerHeight - 260) + 'px'); layoutOverlay(); };
    const up = () => { grip.removeEventListener('pointermove', mv); grip.removeEventListener('pointerup', up); };
    grip.addEventListener('pointermove', mv); grip.addEventListener('pointerup', up);
  });
})();

// ---------------- boot ----------------
(async () => {
  try {
    R = await import(`${API}/public/renderer.js`);
    // fonts are large: load them in the background and redraw when ready
    loadFonts().then(() => { if (P()) renderAll(); }).catch((e) => toast('フォントの読み込みに失敗: ' + e.message, true));
    loadBase().then(() => { if (P()) renderAll(); }).catch((e) => toast('画像の読み込みに失敗: ' + e.message, true));
  } catch (e) {
    showSettings(`バックエンド(${API})に接続できません: ${e.message}`);
    return;
  }
  const want = qs.get('project') || localStorage.getItem(LS.project);
  if (want) {
    try { await openProject(want); return; } catch { localStorage.removeItem(LS.project); }
  }
  showProjects();
})();
