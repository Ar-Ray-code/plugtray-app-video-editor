import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { decodeF32, writeWav, envelope, unmix, SR } from './audio.mjs';

// Optional importer for Array-chat compatible conversation-log servers. Disabled unless ARRAY_CHAT_URL is set.
export const ARRAY_CHAT = (process.env.ARRAY_CHAT_URL || '').replace(/\/$/, '');
function needChat() { if (!ARRAY_CHAT) throw Object.assign(new Error('conversation import is disabled (ARRAY_CHAT_URL is not set)'), { code: 501 }); }
export const uid = (p = '') => p + crypto.randomBytes(5).toString('hex');

async function download(url, file) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`GET ${url}: ${r.status}`);
  await fs.writeFile(file, Buffer.from(await r.arrayBuffer()));
}

export async function listConversations(q = '') {
  needChat();
  const r = await fetch(`${ARRAY_CHAT}/logs/api/list?q=${encodeURIComponent(q)}`);
  if (!r.ok) throw new Error(`conversation list: ${r.status}`);
  return r.json();
}

async function resolveConversation(cid) {
  needChat();
  let r = await fetch(`${ARRAY_CHAT}/logs/api/c/${encodeURIComponent(cid)}`);
  if (r.status === 404) {
    const list = await listConversations(cid);
    const hit = list.find((x) => x.short_id === cid || x.id === cid || x.id.startsWith(cid));
    if (!hit) throw new Error(`conversation ${cid} not found`);
    r = await fetch(`${ARRAY_CHAT}/logs/api/c/${encodeURIComponent(hit.id)}`);
  }
  if (!r.ok) throw new Error(`conversation detail: ${r.status}`);
  return r.json();
}

// Speaker look for imported conversations; names/sub text can be overridden per import.
const SPEAKER_DEFAULTS = {
  model: { color: '#19c3e6', name: 'AI', subText: '' },
  user: { color: '#ff6fae', name: 'User', subText: '' },
};
function speakers(opts = {}) {
  const pick = (k) => ({ ...SPEAKER_DEFAULTS[k], ...Object.fromEntries(Object.entries(opts[k] || {}).filter(([, v]) => typeof v === 'string')) });
  return { model: pick('model'), user: pick('user') };
}

// A bubble stays up until the same speaker's next line, or the other speaker's 2nd line after it,
// appears — but never before the line itself has been spoken (+0.3s).
function bubbleClips(lines, base, duration, all) {
  const sorted = [...all].sort((a, b) => a.start - b.start);
  return lines.map((ln) => {
    const after = sorted.filter((x) => x.start > ln.start);
    let end = duration, other = 0;
    for (const x of after) {
      if (x.speaker === ln.speaker) { end = x.start; break; }
      if (++other === 2) { end = x.start; break; }
    }
    const ownNext = after.find((x) => x.speaker === ln.speaker)?.start ?? duration;
    end = Math.min(ownNext, Math.max(end, ln.end + 0.3));
    return {
      id: uid('c_'), type: 'bubble', name: ln.text.slice(0, 12), start: round(ln.start), dur: round(Math.max(0.2, end - ln.start)),
      props: { ...base, text: ln.text, originalText: ln.text },
    };
  });
}
const round = (x) => Math.round(x * 1000) / 1000;

const FAREWELL = /じゃあね|またね|バイバイ|ばいばい|おやすみ/;
// character clips: base pose, switching to "wave" around farewell lines
function characterClips(lines, duration, name, props) {
  const cuts = [];
  for (const l of lines) if (FAREWELL.test(l.text)) cuts.push([Math.max(0, l.start - 0.3), Math.min(duration, l.end + 1.2)]);
  const merged = [];
  for (const c of cuts) { const last = merged[merged.length - 1]; if (last && c[0] <= last[1]) last[1] = Math.max(last[1], c[1]); else merged.push([...c]); }
  const clips = [];
  let t = 0;
  const add = (s, e, pose) => { if (e - s > 0.04) clips.push({ id: uid('c_'), type: 'character', name, start: round(s), dur: round(e - s), props: { ...props, pose } }); };
  for (const [s, e] of merged) { add(t, s, props.pose); add(s, e, 'wave'); t = e; }
  if (clips.length && duration - t < 1.0) clips[clips.length - 1].dur = round(duration - clips[clips.length - 1].start);
  else add(t, duration, props.pose);
  if (clips[0]) Object.assign(clips[0].props, { intro: 'popup', introDelay: props.introDelay ?? 0.2 });
  return clips;
}

export function defaultTimeline(duration, lines, assets, spk = speakers()) {
  const AI = spk.model, USER = spk.user;
  const ai = lines.filter((l) => l.speaker === 'model');
  const us = lines.filter((l) => l.speaker === 'user');
  const full = (type, name, props) => ({ id: uid('c_'), type, name, start: 0, dur: round(duration), props });
  const aiBubble = { x: 240, y: 28, w: 1440, h: 262, border: AI.color, tailX: 470, tailY: 336, fontSize: 56, speaker: 'ai' };
  const usBubble = { x: 560, y: 680, w: 720, h: 350, border: USER.color, tailX: 1410, tailY: 800, fontSize: 52, speaker: 'user' };
  const tracks = [
    { id: 'v_text', name: 'テロップ', type: 'video', clips: [] },
    { id: 'v_bub_ai', name: '吹き出し AI', type: 'video', clips: bubbleClips(ai, aiBubble, duration, lines) },
    { id: 'v_bub_user', name: '吹き出し User', type: 'video', clips: bubbleClips(us, usBubble, duration, lines) },
    { id: 'v_np_ai', name: '名札 AI', type: 'video', clips: [full('nameplate', AI.name, { text: AI.name, subText: AI.subText, subFontSize: 30, bg: AI.color, x: 320, y: AI.subText ? 992 : 1008, fontSize: AI.subText ? 52 : 56 })] },
    { id: 'v_np_user', name: '名札 User', type: 'video', clips: [full('nameplate', USER.name, { text: USER.name, subText: USER.subText, subFontSize: 30, bg: USER.color, x: 1600, y: USER.subText ? 992 : 1008, fontSize: USER.subText ? 52 : 56 })] },
    { id: 'v_chr_ai', name: 'キャラ AI', type: 'video', clips: characterClips(ai, duration, AI.name, { pose: 'talk', x: 320, y: 1080, scale: 1.35, flip: true, cropBottom: 560, lipSync: 'a_ai', phase: 0 }) },
    { id: 'v_chr_user', name: 'キャラ User', type: 'video', clips: characterClips(us, duration, USER.name, { pose: 'surprised', x: 1600, y: 1080, scale: 1.35, flip: false, cropBottom: 560, lipSync: 'a_user', phase: 1.3 }) },
    { id: 'v_bg', name: '背景', type: 'video', clips: [full('background', '黄白タイル', { colorA: '#ffe14d', colorB: '#ffffff', tile: 120, speed: 50, angle: 135 })] },
    { id: 'a_ai', name: 'AI 音声', type: 'audio', clips: assets.ai ? [full('audio', 'AI 音声', { asset: assets.ai, offset: 0, gain: 1 })] : [] },
    { id: 'a_user', name: 'User 音声(変換)', type: 'audio', clips: assets.user ? [full('audio', 'User 音声(変換)', { asset: assets.user, offset: 0, gain: 1 })] : [] },
  ];
  return tracks;
}

export async function importConversation(dataDir, cid, opts = {}) {
  const conv = await resolveConversation(cid);
  if (!conv.has_converted) throw new Error('this conversation has no voice-converted audio');
  const id = uid('p_');
  const dir = path.join(dataDir, 'projects', id);
  const adir = path.join(dir, 'assets');
  await fs.mkdir(adir, { recursive: true });
  const base = `${ARRAY_CHAT}/logs/api/c/${encodeURIComponent(conv.id)}/audio`;
  await download(`${base}?mode=model`, path.join(adir, 'src_model.wav'));
  await download(`${base}?mode=converted`, path.join(adir, 'src_converted_mix.wav'));
  const model = await decodeF32(path.join(adir, 'src_model.wav'));
  const mix = await decodeF32(path.join(adir, 'src_converted_mix.wav'));
  const lines = conv.lines.map((l) => ({ speaker: l.speaker, start: l.start, end: l.end, text: l.text }));
  const spans = lines.filter((l) => l.speaker === 'user').map((l) => [l.start, l.end]);
  const user = unmix(mix, model, spans);
  await writeWav(path.join(adir, 'ai.wav'), model);
  await writeWav(path.join(adir, 'user_converted.wav'), user.data);
  const duration = Math.max(model.length, mix.length) / SR;
  const assets = {
    ai: { id: 'ai', type: 'audio', name: 'AI 音声 (model)', file: 'ai.wav', duration: model.length / SR, envelope: envelope(model) },
    user: { id: 'user', type: 'audio', name: 'User 音声 (変換済)', file: 'user_converted.wav', duration: user.data.length / SR, envelope: envelope(user.data), note: `converted_mix から復元 (${user.method})` },
  };
  const project = {
    version: 1, id, name: `${conv.title || conv.short_id} (${conv.short_id})`,
    width: 1920, height: 1080, fps: 30, duration: round(duration),
    source: { kind: 'array-chat', conversationId: conv.id, shortId: conv.short_id, title: conv.title, lines },
    assets,
    tracks: defaultTimeline(duration, lines, { ai: 'ai', user: 'user' }, speakers(opts.speakers)),
    created: new Date().toISOString(), updated: new Date().toISOString(),
  };
  await fs.writeFile(path.join(dir, 'project.json'), JSON.stringify(project, null, 1));
  return project;
}

export async function addAudioAsset(dir, project, name, buf) {
  const id = uid('as_');
  const ext = (path.extname(name) || '.bin').toLowerCase();
  const raw = path.join(dir, 'assets', id + ext);
  await fs.writeFile(raw, buf);
  const f32 = await decodeF32(raw);
  const file = id + '.wav';
  await writeWav(path.join(dir, 'assets', file), f32);
  project.assets[id] = { id, type: 'audio', name, file, duration: f32.length / SR, envelope: envelope(f32) };
  return project.assets[id];
}

export async function addImageAsset(dir, project, name, buf, loadImage) {
  const id = uid('as_');
  const ext = (path.extname(name) || '.png').toLowerCase();
  const file = id + ext;
  await fs.writeFile(path.join(dir, 'assets', file), buf);
  const img = await loadImage(buf);
  project.assets[id] = { id, type: 'image', name, file, width: img.width, height: img.height };
  return project.assets[id];
}

// Re-fetch the converted user voice from the conversation server (after it has been regenerated there)
export async function refreshConvertedAudio(dataDir, project) {
  if (project.source?.kind !== 'array-chat') throw Object.assign(new Error('this project was not imported from a conversation'), { code: 400 });
  const conv = await resolveConversation(project.source.conversationId);
  const adir = path.join(dataDir, 'projects', project.id, 'assets');
  const base = `${ARRAY_CHAT}/logs/api/c/${encodeURIComponent(conv.id)}/audio`;
  await download(`${base}?mode=model`, path.join(adir, 'src_model.wav'));
  await download(`${base}?mode=converted`, path.join(adir, 'src_converted_mix.wav'));
  const model = await decodeF32(path.join(adir, 'src_model.wav'));
  const mix = await decodeF32(path.join(adir, 'src_converted_mix.wav'));
  const spans = conv.lines.filter((l) => l.speaker === 'user').map((l) => [l.start, l.end]);
  const user = unmix(mix, model, spans);
  await writeWav(path.join(adir, 'user_converted.wav'), user.data);
  const a = project.assets.user;
  Object.assign(a, { duration: user.data.length / SR, envelope: envelope(user.data), note: `converted_mix から復元 (${user.method}) ${new Date().toISOString()}`, version: Date.now() });
  return a;
}

// Empty project: a background, one caption track and two audio tracks.
export async function createProject(dataDir, opts = {}) {
  const id = uid('p_');
  const dir = path.join(dataDir, 'projects', id);
  await fs.mkdir(path.join(dir, 'assets'), { recursive: true });
  const duration = round(Math.max(1, +opts.duration || 30));
  const now = new Date().toISOString();
  const project = {
    version: 1, id, name: String(opts.name || 'Untitled'),
    width: +opts.width || 1920, height: +opts.height || 1080, fps: +opts.fps || 30, duration,
    source: { kind: 'blank' }, assets: {},
    tracks: [
      { id: 'v_text', name: 'テロップ', type: 'video', clips: [] },
      { id: 'v_main', name: 'ビデオ 1', type: 'video', clips: [] },
      { id: 'v_bg', name: '背景', type: 'video', clips: [{ id: uid('c_'), type: 'background', name: 'タイル背景', start: 0, dur: duration, props: { colorA: '#ffe14d', colorB: '#ffffff', tile: 120, speed: 50, angle: 135 } }] },
      { id: 'a_1', name: 'オーディオ 1', type: 'audio', clips: [] },
      { id: 'a_2', name: 'オーディオ 2', type: 'audio', clips: [] },
    ],
    created: now, updated: now,
  };
  await fs.writeFile(path.join(dir, 'project.json'), JSON.stringify(project, null, 1));
  return project;
}
