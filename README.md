# Video Editor (PlugTray app)

A video editing plugin for PlugTray that you edit **together with AI**. You work on a Premiere-style timeline with layers, and in the same project you can ask a PlugTray agent (Claude, Codex, …) to make changes: "show the second bubble half a second earlier", "add a title for the first 3 seconds", "fade to black at the end". The agent edits the project through the backend's HTTP API, and its changes appear in your timeline within a few seconds and can be undone with Ctrl+Z.

PlugTray installs the UI from this directory and serves it at `/apps/video-editor/`. Rendering and encoding run on a separate backend (`server/`), ideally on a GPU host (NVENC). The browser preview, the frames the agent checks and the exported MP4 all come from **one renderer** (`server/public/renderer.js`), so what you see is what you export.

```
PlugTray  /apps/video-editor/  (dist/)        render backend  server/  (:8240)
  timeline / preview / AI tab ───HTTP───▶  projects, assets, frame.png, MP4 export (ffmpeg)
  AI tab ──▶ PlugTray agent session ─HTTP─▶  same API, documented in /skills/SKILL.md
```

## Install

### 1. Start the backend

On the machine that should do the rendering (Docker; NVIDIA Container Toolkit for NVENC):

```sh
npm run build                    # copies the UI into dist/ and server/app/
cd server
cp .env.example .env             # then edit: VIDEO_EDITOR_BIND, ARRAY_CHAT_URL (optional)
docker compose up -d --build     # without an NVIDIA GPU: docker compose -f compose.yaml -f compose.cpu.yaml up -d --build
```

| Variable (`server/.env`) | Default | Meaning |
| --- | --- | --- |
| `VIDEO_EDITOR_BIND` | `127.0.0.1:8240` | Address and port to publish. Use an address the browser and the agents can reach. |
| `VIDEO_EDITOR_UID` | `1000:1000` | Owner of `server/data/` |
| `ARRAY_CHAT_URL` | (empty) | Optional conversation-log server for **Import** (see below). Empty disables it. |

Projects are stored in `server/data/projects/<id>/` (`project.json`, `assets/`, `renders/`, `history/`). Machine-specific compose additions (extra hosts, other GPU settings) go in `server/compose.override.yaml`, which is not tracked. The backend has no authentication; publish it only on a trusted network.

Check it with `curl http://<backend>:8240/api/health`. The same UI is also served by the backend at `http://<backend>:8240/app/` (the AI tab there only offers the copyable request).

### 2. Install the app into PlugTray

```sh
VIDEO_EDITOR_API_URL=http://<backend>:8240 npm run build
```

Without Node.js on the host: `docker build --output type=local,dest=dist --build-arg VIDEO_EDITOR_API_URL=http://<backend>:8240 .`

`VIDEO_EDITOR_API_URL` is written to `dist/config.json` and is the backend URL the browser uses. If it is empty, the app uses port 8240 on the host that serves PlugTray. It can also be changed per browser with ⚙ in the app, or with `?api=<url>`.

Then open **Settings → Apps → + Install App** in PlugTray and enter this directory's absolute path as seen by the PlugTray server (inside the container when PlugTray runs in Docker), or call `POST /api/installed-apps` with `{ "path": "<absolute path>" }`, or list the path in `PLUGTRAY_APP_PATHS`. After rebuilding, press the refresh button of the installed entry (or `POST /api/installed-apps/video-editor/reinstall`).

`plugtray-app.json` is the manifest PlugTray reads (`id`, `title`, `version`, `description`, `static: "dist"`, `tags`). The `Multimedia` tag lists the app under **Apps**.

### One-step deploy over ssh

`deploy.sh` builds, copies `server/` to a backend host, runs `docker compose up -d --build` there and installs or refreshes the PlugTray app:

```sh
BACKEND_HOST=user@gpu-host VIDEO_EDITOR_API_URL=http://gpu-host:8240 ./deploy.sh
```

`BACKEND_DIR` (default `apps/plugtray-video-editor`, relative to the remote home) and `PLUGTRAY_URL` (default `http://localhost:3780`) can be overridden. `.env` and `compose.override.yaml` in the remote directory are kept.

## Editing with AI

**Inside PlugTray** — open the app from **Apps** and use the **🤖 AI** tab:

1. Choose an agent (the providers configured in PlugTray) and write what you want to change. `Ctrl+Enter` sends.
2. The first message starts a PlugTray session with the backend URL, the project ID, your playhead position and selected clip, and points the agent to `<backend>/skills/SKILL.md`. Later messages continue the same session (one session per project; **＋ 新しい会話** starts another). When opened from Apps with a workspace, the session runs in that workspace.
3. The agent reads the project, edits it with the API, renders frames (`frame.png`) to check the result and reports back in the tab. The timeline reloads automatically when the project changes on the server; your previous state stays on the undo stack.
4. Tool approvals that the agent requests are answered in PlugTray's session view (the tab shows when one is pending).

**With any other agent** — press **依頼文をコピー** (copy request) in the AI tab, or give the agent `<backend>/skills/SKILL.md` and the project ID. Anything that can make HTTP requests can edit the project.

Concurrent edits are guarded: a save carries the `updated` timestamp it was based on, and the backend rejects a stale one with `409`. The editor then loads the newer version and keeps your own change one Ctrl+Z away; agents are told to re-read and retry.

## Backend API

Full reference for agents: [`server/skill/SKILL.md`](server/skill/SKILL.md) (served at `/skills/SKILL.md`).

`GET /api/health` · `GET|POST /api/projects` · `GET|PUT|DELETE /api/projects/:id` · `GET /api/projects/:id/meta` · `POST /api/projects/:id/ops` · `GET /api/projects/:id/frame.png?t=&scale=` · `POST /api/projects/:id/assets` · `GET /api/projects/:id/history[/:ts]` · `POST /api/projects/:id/duplicate` · `POST /api/projects/:id/render` · `GET /api/jobs/:id` · `POST /api/jobs/:id/cancel` · `GET /api/projects/:id/renders`

## Features

- **Timeline**: video and audio tracks (layers), move/trim with snapping (overlaps are overwritten), split (S / razor tool), merge, duplicate, copy/paste, undo/redo, in/out points, and per-track hide, mute, solo, lock and reordering. Audio clips show waveforms.
- **Program monitor**: drag bubbles, nameplates, captions, images and characters directly in the preview; bubbles also have handles for the tail and the size.
- **Clip types**: moving tile background, character (bundled sprites, waist-up crop, lip-sync to an audio track, poses, pop-up entrance, yaw card-flip on pose changes), speech bubble, nameplate (with an optional second line), caption text, image, solid colour / fade to black, and audio.
- **Script tab**: every bubble's text in one list for quick fixes; the original text is kept for reverting.
- **Projects**: create empty projects (16:9, 9:16, 720p), auto-save, version history, duplicate.
- **Export**: H.264 MP4 via NVENC (libx264 when NVENC is unavailable), whole timeline or the in–out range.
- **Import (optional)**: with `ARRAY_CHAT_URL` set, a conversation from an Array-chat compatible log server becomes a two-character talk project (AI and user voices on separate tracks with lip-sync, bubbles and nameplates). Nameplate texts are entered at import. If the server has a voice-converted user track, it is reconstructed from the converted mix and the AI-only audio; **Re-fetch converted voice** in Assets pulls it again after it has been regenerated on the server.

## Shortcuts

Space play · ←/→ frame · Shift+←/→ 1 s · ↑/↓ edit points · S split · C razor · V select · M merge bubbles · Delete · Ctrl+D duplicate · Ctrl+C/V · Ctrl+Z / Ctrl+Shift+Z · I/O in/out · Ctrl+S save · Ctrl+wheel zoom · \ fit

## TODO

Not supported yet:

- [ ] Video files as clips (only images, audio and the bundled character)
- [ ] Custom characters / sprite sets from the UI (sprites are prepared with `tools/sprites/`)
- [ ] Keyframe animation of position, scale and opacity; transitions other than fades and the character card flip
- [ ] Multi-clip selection, ripple delete/insert, track effects
- [ ] Opening assets from and saving exports to the PlugTray Explorer (workspace files)
- [ ] Answering agent approvals and choosing the model from the AI tab
- [ ] Operation-level merging of simultaneous edits (currently whole-project optimistic locking)
- [ ] Authentication and per-user access on the backend API
- [ ] More than one export job at a time; export presets (resolution, bitrate, codec)
- [ ] Font selection (bundled M PLUS Rounded 1c only) and PlugTray font-size setting (`--plugtray-font-scale`)
- [ ] UI languages other than Japanese

## Development

The frontend is dependency-free ES modules in `src/` (`npm run build` copies it). `npm run check` syntax-checks the main files. The backend (`server/`) is Node.js 24 with `@napi-rs/canvas` and ffmpeg; `cd server && npm install && DATA_DIR=./data node src/server.mjs` runs it without Docker.

## Assets

- Fonts: M PLUS Rounded 1c (SIL OFL 1.1, `server/public/fonts/OFL.txt`).
- Character sprites: cut out from a character sheet with `tools/sprites/` (`extract_sprites.py` → `close_mouth.py` → `open_mouth.py` → `fix_think_gray.py`; Python with Pillow, NumPy and SciPy).
