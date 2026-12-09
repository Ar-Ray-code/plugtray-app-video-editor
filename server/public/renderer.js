// Shared frame renderer: used by the browser preview AND the server-side encoder
// (Node + @napi-rs/canvas). Keep it dependency-free and deterministic in `t`.

export const FONTS = {
  bold: 'TMR-Bold',
  extra: 'TMR-ExtraBold',
  black: 'TMR-Black',
};
export const FONT_FILES = {
  'TMR-Bold': 'MPLUSRounded1c-Bold.ttf',
  'TMR-ExtraBold': 'MPLUSRounded1c-ExtraBold.ttf',
  'TMR-Black': 'MPLUSRounded1c-Black.ttf',
};

// pose family -> {open, closed}; families without an open-mouth variant never flap
// body = silhouette group; switching between different bodies plays the "card flip" (yaw) transition
export const POSE_FAMILIES = {
  talk: { open: 'talk', closed: 'talk_closed', base: 'talk', body: 'gesture', label: '話す(手振り)' },
  surprised: { open: 'surprised', closed: 'surprised_closed', base: 'surprised', body: 'down', label: '通常(手下げ)' },
  smile: { open: 'smile_open', closed: 'smile', base: 'smile', body: 'down', label: 'にっこり(目閉じ)' },
  think: { open: 'think_open', closed: 'think', base: 'think', body: 'chin', label: '考える' },
  wave: { open: 'wave', closed: 'wave_closed', base: 'wave', body: 'wave', label: '手を振る' },
};
export const POSE_IMAGES = ['talk', 'talk_closed', 'surprised', 'surprised_closed', 'wave', 'wave_closed', 'smile', 'smile_open', 'think', 'think_open'];

export const CLIP_TYPES = {
  background: { label: '背景', color: '#d6b52a' },
  character: { label: 'キャラ', color: '#4f8f5a' },
  bubble: { label: '吹き出し', color: '#3a7bd5' },
  solid: { label: '単色/暗転', color: '#444444' },
  nameplate: { label: '名札', color: '#a256c2' },
  text: { label: 'テキスト', color: '#c76a2a' },
  image: { label: '画像', color: '#7a7a7a' },
  audio: { label: '音声', color: '#2e8b7a' },
};

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const ease = (x) => 1 - Math.pow(1 - clamp(x, 0, 1), 3);
const easeOutBack = (x, k = 2.2) => { x = clamp(x, 0, 1) - 1; return 1 + (k + 1) * x * x * x + k * x * x; };
const bodyOf = (c) => (POSE_FAMILIES[c.props.pose] || POSE_FAMILIES.talk).body;

// neighbours on the same track that touch this clip (for pose transitions)
function adjacent(track, clip) {
  let prev = null, next = null;
  for (const c of track.clips) {
    if (c === clip || c.type !== clip.type) continue;
    if (Math.abs(c.start + c.dur - clip.start) < 0.02) prev = c;
    if (Math.abs(clip.start + clip.dur - c.start) < 0.02) next = c;
  }
  return { prev, next };
}

// horizontal scale of the "card flip" (yaw) transition, 1 = facing front
export function flipScale(track, clip, t) {
  const p = clip.props;
  if (p.flipTransition === false || !track) return 1;
  const half = (p.flipDur ?? 0.18) / 2;
  const { prev, next } = adjacent(track, clip);
  let k = 1;
  const lt = t - clip.start, rt = clip.start + clip.dur - t;
  if (prev && bodyOf(prev) !== bodyOf(clip) && lt < half) k = Math.min(k, Math.sin((lt / half) * Math.PI / 2));
  if (next && bodyOf(next) !== bodyOf(clip) && rt < half) k = Math.min(k, Math.sin((rt / half) * Math.PI / 2));
  return Math.max(0, k);
}

export function clipAt(track, t) {
  for (const c of track.clips) if (t >= c.start && t < c.start + c.dur) return c;
  return null;
}

// ---------- audio envelope (lip sync) ----------
export function envelopeAt(project, trackId, t, win = 0) {
  const tr = project.tracks.find((x) => x.id === trackId);
  if (!tr || tr.muted) return 0;
  const c = clipAt(tr, t);
  if (!c) return 0;
  const a = project.assets[c.props.asset];
  if (!a || !a.envelope) return 0;
  const { rate, data } = a.envelope;
  const at = t - c.start + (c.props.offset || 0);
  const i0 = Math.floor((at - win) * rate), i1 = Math.floor((at + win) * rate);
  let m = 0;
  for (let i = i0; i <= i1; i++) if (i >= 0 && i < data.length) m = Math.max(m, data[i]);
  return m * (c.props.gain ?? 1);
}

export function characterPose(project, clip, t) {
  const p = clip.props;
  const fam = POSE_FAMILIES[p.pose] || POSE_FAMILIES.talk;
  let open = false, speaking = false, level = 0;
  if (p.lipSync && p.lipSync !== 'none') {
    level = envelopeAt(project, p.lipSync, t, 0.03);
    speaking = envelopeAt(project, p.lipSync, t, 0.2) > (p.speakThreshold ?? 0.1);
    open = speaking && level > (p.openThreshold ?? 0.22);
  }
  return { image: open ? fam.open : fam.closed, base: fam.base, speaking, level };
}

// ---------- drawing helpers ----------
function rr(ctx, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

const NO_LINE_START = '、。，．,.！？!?」』）)ーぁぃぅぇぉっゃゅょァィゥェォッャュョ…・';
export function wrapText(ctx, text, maxW) {
  const out = [];
  for (const para of String(text ?? '').split('\n')) {
    let line = '';
    for (const ch of Array.from(para)) {
      const test = line + ch;
      if (line && ctx.measureText(test).width > maxW) {
        if (NO_LINE_START.includes(ch)) { line = test; continue; } // hang punctuation
        out.push(line);
        line = ch;
      } else line = test;
    }
    out.push(line);
  }
  return out;
}

function fadeAlpha(clip, t) {
  const p = clip.props;
  const lt = t - clip.start, rt = clip.start + clip.dur - t;
  let a = 1;
  if (p.fadeIn > 0) a = Math.min(a, clamp(lt / p.fadeIn, 0, 1));
  if (p.fadeOut > 0) a = Math.min(a, clamp(rt / p.fadeOut, 0, 1));
  return a * (p.opacity ?? 1);
}

// ---------- clip renderers ----------
function drawBackground(ctx, W, H, clip, t) {
  const p = clip.props;
  const s = p.tile || 120;
  ctx.fillStyle = p.colorB || '#ffffff';
  ctx.fillRect(0, 0, W, H);
  const ang = ((p.angle ?? 135) * Math.PI) / 180;
  const dist = (p.speed ?? 60) * (t - clip.start);
  const per = 2 * s;
  const ox = (((Math.cos(ang) * dist) % per) + per) % per;
  const oy = (((Math.sin(ang) * dist) % per) + per) % per;
  ctx.fillStyle = p.colorA || '#ffe14d';
  const r = p.tileRadius || 0;
  for (let gy = -2; gy * s < H + s; gy++) {
    for (let gx = -2; gx * s < W + s; gx++) {
      if (((gx + gy) & 1) !== 0) continue;
      const x = gx * s + ox, y = gy * s + oy;
      if (r > 0) { rr(ctx, x, y, s, s, r); ctx.fill(); } else ctx.fillRect(x, y, s, s);
    }
  }
}

function drawCharacter(ctx, clip, t, res, project, track) {
  const p = clip.props;
  const st = characterPose(project, clip, t);
  const img = res.images[st.image];
  const meta = res.poses?.[st.base] || {};
  if (!img) return;
  // intro: the standee pops up from nothing, pivoting at its bottom edge (no translation)
  let sx = 1, sy = 1;
  if (p.intro === 'popup') {
    const lt = t - clip.start - (p.introDelay || 0), d = p.introDur ?? 0.55;
    if (lt < 0) return;
    if (lt < d) { sy = Math.max(0, easeOutBack(lt / d)); sx = 1 + (1 - Math.min(1, sy)) * 0.25 - (sy - 1) * 0.6; }
  }
  const fk = flipScale(track, clip, t);
  if (fk <= 0.001) return;
  sx *= fk;
  const scale = p.scale ?? 1.25;
  const cropH = Math.min(p.cropBottom ?? 560, img.height);
  const anchorX = meta.anchorX ?? img.width / 2;
  let bob = 0;
  if (p.bob !== false) {
    bob = Math.sin((t + (p.phase || 0)) * 2.2) * 3; // breathing
    if (st.speaking) bob -= Math.abs(Math.sin((t - clip.start) * 9)) * 6;
  }
  ctx.save();
  ctx.translate(p.x ?? 330, (p.y ?? 1080) + bob);
  ctx.scale(sx, sy);
  if (p.flip) ctx.scale(-1, 1);
  ctx.scale(scale, scale);
  ctx.drawImage(img, 0, 0, img.width, cropH, -anchorX, -cropH, img.width, cropH);
  ctx.restore();
}

export function nameplateBox(ctx, p) {
  const fs = p.fontSize ?? 52;
  ctx.font = `${fs}px "${FONTS.black}"`;
  let tw = ctx.measureText(p.text || '').width;
  let sh = 0;
  if (p.subText) {
    const sfs = p.subFontSize ?? Math.round(fs * 0.55);
    ctx.font = `${sfs}px "${FONTS.extra}"`;
    tw = Math.max(tw, ctx.measureText(p.subText).width);
    sh = sfs * 1.3;
  }
  const w = tw + (p.padX ?? 34) * 2, h = fs * 1.25 + sh + (p.padY ?? 10) * 2;
  return { x: (p.x ?? 0) - w / 2, y: (p.y ?? 0) - h / 2, w, h };
}

function outlinedText(ctx, text, x, y, p, fs) {
  ctx.lineJoin = 'round';
  ctx.miterLimit = 2;
  const sw = p.strokeWidth ?? Math.round(fs * 0.18);
  if (sw > 0) {
    ctx.strokeStyle = p.stroke || '#000';
    ctx.lineWidth = sw;
    ctx.strokeText(text, x, y);
  }
  ctx.fillStyle = p.textColor || '#fff';
  ctx.fillText(text, x, y);
}

function drawNameplate(ctx, clip) {
  const p = clip.props;
  const fs = p.fontSize ?? 52;
  const b = nameplateBox(ctx, p);
  ctx.save();
  if (p.shadow !== false) {
    ctx.fillStyle = 'rgba(0,0,0,0.25)';
    rr(ctx, b.x + 6, b.y + 8, b.w, b.h, p.radius ?? 18);
    ctx.fill();
  }
  ctx.fillStyle = p.bg || '#19c3e6';
  rr(ctx, b.x, b.y, b.w, b.h, p.radius ?? 18);
  ctx.fill();
  if ((p.borderWidth ?? 5) > 0) {
    ctx.lineWidth = p.borderWidth ?? 5;
    ctx.strokeStyle = p.border || '#ffffff';
    ctx.stroke();
  }
  ctx.font = `${fs}px "${FONTS.black}"`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const padY = p.padY ?? 10;
  outlinedText(ctx, p.text || '', p.x, b.y + padY + fs * 0.625 + fs * 0.04, p, fs);
  if (p.subText) {
    const sfs = p.subFontSize ?? Math.round(fs * 0.55);
    ctx.font = `${sfs}px "${FONTS.extra}"`;
    outlinedText(ctx, p.subText, p.x, b.y + padY + fs * 1.25 + sfs * 0.6, { ...p, strokeWidth: Math.round((p.strokeWidth ?? Math.round(fs * 0.18)) * 0.6) }, sfs);
  }
  ctx.restore();
}

export function bubbleLayout(ctx, p) {
  const pad = p.padding ?? 36;
  let fs = p.fontSize ?? 50;
  let lines;
  for (;;) {
    ctx.font = `${fs}px "${FONTS.bold}"`;
    lines = wrapText(ctx, p.text, p.w - pad * 2);
    const need = lines.length * fs * (p.lineHeight ?? 1.4);
    if (need <= p.h - pad * 2 || fs <= 22) break;
    fs -= 2;
  }
  return { fs, lines, pad };
}

function drawBubble(ctx, clip, t) {
  const p = clip.props;
  const lt = t - clip.start;
  let sc = 1;
  if ((p.pop ?? true) && lt < 0.18) sc = 0.85 + 0.15 * ease(lt / 0.18);
  const cx = p.x + p.w / 2, cy = p.y + p.h / 2;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.scale(sc, sc);
  ctx.translate(-cx, -cy);
  const r = p.radius ?? 44, bw = p.borderWidth ?? 8;
  // body + tail as one path
  const body = () => {
    rr(ctx, p.x, p.y, p.w, p.h, r);
  };
  const tail = () => {
    if (p.tailX == null) return;
    const bx = clamp(p.tailX, p.x + r + 30, p.x + p.w - r - 30);
    const by = clamp(p.tailY, p.y + r + 30, p.y + p.h - r - 30);
    // base on the nearest edge
    const tw = p.tailWidth ?? 70;
    ctx.beginPath();
    if (p.tailY > p.y + p.h) { ctx.moveTo(bx - tw / 2, p.y + p.h - 2); ctx.lineTo(p.tailX, p.tailY); ctx.lineTo(bx + tw / 2, p.y + p.h - 2); }
    else if (p.tailY < p.y) { ctx.moveTo(bx - tw / 2, p.y + 2); ctx.lineTo(p.tailX, p.tailY); ctx.lineTo(bx + tw / 2, p.y + 2); }
    else if (p.tailX > p.x + p.w) { ctx.moveTo(p.x + p.w - 2, by - tw / 2); ctx.lineTo(p.tailX, p.tailY); ctx.lineTo(p.x + p.w - 2, by + tw / 2); }
    else { ctx.moveTo(p.x + 2, by - tw / 2); ctx.lineTo(p.tailX, p.tailY); ctx.lineTo(p.x + 2, by + tw / 2); }
    ctx.closePath();
  };
  if (p.shadow !== false) {
    ctx.save();
    ctx.translate(6, 10);
    ctx.fillStyle = 'rgba(0,0,0,0.18)';
    body(); ctx.fill(); tail(); ctx.fill();
    ctx.restore();
  }
  ctx.lineJoin = 'round';
  ctx.fillStyle = p.bg || '#ffffff';
  ctx.strokeStyle = p.border || '#19c3e6';
  ctx.lineWidth = bw;
  tail(); ctx.stroke();
  body(); ctx.stroke();
  tail(); ctx.fill();
  body(); ctx.fill();
  // text
  const { fs, lines, pad } = bubbleLayout(ctx, p);
  const lh = fs * (p.lineHeight ?? 1.4);
  ctx.font = `${fs}px "${FONTS.bold}"`;
  ctx.textBaseline = 'middle';
  ctx.fillStyle = p.textColor || '#3a3a3a';
  const align = p.align || 'left';
  ctx.textAlign = align;
  const tx = align === 'center' ? p.x + p.w / 2 : align === 'right' ? p.x + p.w - pad : p.x + pad;
  const total = lines.length * lh;
  let y = p.valign === 'top' ? p.y + pad + lh / 2 : p.y + p.h / 2 - total / 2 + lh / 2;
  let shown = Infinity;
  if (p.typewriter) shown = Math.floor(lt * (p.cps ?? 14));
  for (const ln of lines) {
    let s = ln;
    if (shown !== Infinity) { s = Array.from(ln).slice(0, Math.max(0, shown)).join(''); shown -= Array.from(ln).length; }
    if (s) ctx.fillText(s, tx, y);
    y += lh;
  }
  ctx.restore();
}

function drawText(ctx, clip) {
  const p = clip.props;
  const fs = p.fontSize ?? 64;
  ctx.save();
  ctx.font = `${fs}px "${FONTS.black}"`;
  ctx.textAlign = p.align || 'center';
  ctx.textBaseline = 'middle';
  let y = p.y ?? 540;
  for (const ln of String(p.text ?? '').split('\n')) {
    outlinedText(ctx, ln, p.x ?? 960, y, { ...p, textColor: p.color || '#fff' }, fs);
    y += fs * 1.3;
  }
  ctx.restore();
}

function drawImageClip(ctx, clip, res) {
  const p = clip.props;
  const img = res.images['asset:' + p.asset];
  if (!img) return;
  const s = p.scale ?? 1;
  ctx.drawImage(img, (p.x ?? 0) - (img.width * s) / 2, (p.y ?? 0) - (img.height * s) / 2, img.width * s, img.height * s);
}

// Render one frame. Tracks are listed top-first in the UI, so draw in reverse.
export function renderFrame(ctx, project, t, res, opts = {}) {
  const W = project.width, H = project.height;
  ctx.save();
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, W, H);
  const tracks = project.tracks.filter((tr) => tr.type === 'video');
  for (let i = tracks.length - 1; i >= 0; i--) {
    const tr = tracks[i];
    if (tr.hidden) continue;
    const c = clipAt(tr, t);
    if (!c) continue;
    ctx.save();
    ctx.globalAlpha = fadeAlpha(c, t);
    switch (c.type) {
      case 'background': drawBackground(ctx, W, H, c, t); break;
      case 'character': drawCharacter(ctx, c, t, res, project, tr); break;
      case 'solid': ctx.fillStyle = c.props.color || '#000000'; ctx.fillRect(0, 0, W, H); break;
      case 'bubble': drawBubble(ctx, c, t); break;
      case 'nameplate': drawNameplate(ctx, c); break;
      case 'text': drawText(ctx, c); break;
      case 'image': drawImageClip(ctx, c, res); break;
    }
    ctx.restore();
    if (opts.selectedId === c.id && opts.drawSelection) drawSelection(ctx, project, c, t, res);
  }
  ctx.restore();
}

// Bounding box of a clip on the canvas (for selection / dragging in the monitor)
export function clipBounds(ctx, project, c, res) {
  const p = c.props;
  switch (c.type) {
    case 'bubble': return { x: p.x, y: p.y, w: p.w, h: p.h };
    case 'nameplate': return nameplateBox(ctx, p);
    case 'character': {
      const img = res.images[POSE_FAMILIES[p.pose]?.closed || 'talk_closed'];
      const meta = res.poses?.[(POSE_FAMILIES[p.pose]?.base) || 'talk'] || {};
      if (!img) return null;
      const s = p.scale ?? 1.25, ch = Math.min(p.cropBottom ?? 560, img.height);
      const ax = meta.anchorX ?? img.width / 2;
      const left = p.flip ? (p.x - (img.width - ax) * s) : (p.x - ax * s);
      return { x: left, y: p.y - ch * s, w: img.width * s, h: ch * s };
    }
    case 'text': {
      const fs = p.fontSize ?? 64;
      ctx.font = `${fs}px "${FONTS.black}"`;
      const lines = String(p.text ?? '').split('\n');
      const w = Math.max(...lines.map((l) => ctx.measureText(l).width));
      const h = lines.length * fs * 1.3;
      const x = p.align === 'left' ? p.x : p.align === 'right' ? p.x - w : p.x - w / 2;
      return { x, y: p.y - fs * 0.65, w, h };
    }
    case 'image': {
      const img = res.images['asset:' + p.asset];
      if (!img) return null;
      const s = p.scale ?? 1;
      return { x: p.x - (img.width * s) / 2, y: p.y - (img.height * s) / 2, w: img.width * s, h: img.height * s };
    }
  }
  return null;
}

function drawSelection(ctx, project, c, t, res) {
  const b = clipBounds(ctx, project, c, res);
  if (!b) return;
  ctx.save();
  ctx.strokeStyle = '#2d8cff';
  ctx.lineWidth = 3;
  ctx.setLineDash([12, 8]);
  ctx.strokeRect(b.x - 6, b.y - 6, b.w + 12, b.h + 12);
  if (c.type === 'bubble' && c.props.tailX != null) {
    ctx.setLineDash([]);
    ctx.fillStyle = '#2d8cff';
    ctx.beginPath(); ctx.arc(c.props.tailX, c.props.tailY, 12, 0, Math.PI * 2); ctx.fill();
  }
  if (c.type === 'bubble') {
    ctx.setLineDash([]);
    ctx.fillStyle = '#2d8cff';
    ctx.fillRect(b.x + b.w - 12, b.y + b.h - 12, 24, 24);
  }
  ctx.restore();
}

export function projectDuration(project) {
  let d = 0;
  for (const tr of project.tracks) for (const c of tr.clips) d = Math.max(d, c.start + c.dur);
  return d;
}
