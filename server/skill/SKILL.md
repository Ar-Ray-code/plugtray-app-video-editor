---
name: video-editor
description: Edit Video Editor (PlugTray app) projects together with the user through the render backend's HTTP API — read and change the timeline, check frames, and export MP4.
---

# Video Editor

The user edits a video in the Video Editor PlugTray app while you edit the same project through this HTTP API. Every saved change appears in the user's editor within a few seconds, and the user can undo it there (Ctrl+Z).

Base URL: `{{BASE_URL}}` (the backend that served this file). The user's message usually names the project ID (`p_` + 10 hex digits); otherwise list projects and ask.

## Workflow

1. `GET /api/projects/:id` — read the whole project. Keep its `updated` value.
2. Change it with **ops** (preferred for small edits) or by `PUT`ting the whole project. Always send back the `updated` you read; a `409` means the user (or someone else) saved in between: read again, re-apply, retry. Never use `?force=1` unless the user asks.
3. Check the result: `GET /api/projects/:id/frame.png?t=<seconds>&scale=0.5` renders one frame with the same renderer as the export. Look at frames around every change.
4. Report briefly what you changed (clip IDs, times). Export only when the user asks.

## API

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/health` | `nvenc`, `conversationImport`, running jobs |
| GET | `/api/projects` | List projects (`id`, `name`, `duration`, `updated`) |
| POST | `/api/projects` | Create an empty project: `{ name, width, height, fps, duration }` |
| GET | `/api/projects/:id` | Full project JSON |
| GET | `/api/projects/:id/meta` | `{ id, name, updated }` (cheap change check) |
| POST | `/api/projects/:id/ops` | `{ updated, ops: [...] }` — apply edits (below) |
| PUT | `/api/projects/:id` | Replace the project (send the full JSON including `updated`; assets are kept server-side) |
| GET | `/api/projects/:id/frame.png?t=&scale=` | Render one frame (`scale` 0.1–1) |
| POST | `/api/projects/:id/assets` | Upload audio/image: raw body, header `X-File-Name: <url-encoded name>` → asset |
| GET | `/api/projects/:id/history` | Saved versions; `GET .../history/:ts` returns one |
| POST | `/api/projects/:id/render` | Export MP4: `{}` or `{ "range": [start, end] }` → job |
| GET | `/api/jobs/:id` | Job `status` (`running`/`done`/`error`/`cancelled`), `progress`, `file` |
| GET | `/api/projects/:id/renders` | Exported files; download from `/files/projects/:id/renders/<file>` |
| POST | `/api/projects/import` | Only when `conversationImport` is true: `{ conversationId, speakers: { model: { name, subText }, user: { name, subText } } }` |

Errors are JSON `{ "error": "..." }`.

## Ops

```json
{ "updated": "<from GET>", "ops": [
  { "op": "update", "clip": "c_xxx", "start": 12.3, "dur": 2.5, "name": "…", "props": { "text": "新しいセリフ", "fontSize": 60, "obsoleteProp": null } },
  { "op": "add", "track": "v_text", "clipData": { "type": "text", "name": "タイトル", "start": 0, "dur": 3, "props": { "text": "タイトル", "x": 960, "y": 140, "fontSize": 96 } } },
  { "op": "delete", "clip": "c_xxx" },
  { "op": "move", "clip": "c_xxx", "track": "v_other" },
  { "op": "track", "track": "a_1", "muted": true, "name": "BGM" },
  { "op": "addTrack", "type": "video", "name": "テロップ 2", "index": 0 },
  { "op": "project", "name": "…", "duration": 60 }
] }
```

`props` are merged (set a key to `null` to remove it). Ops are applied in order and validated as a whole; nothing is saved if one fails.

## Project model

```text
project: { id, name, width, height, fps, duration, updated, assets: { <assetId>: asset }, tracks: [track], source }
track:   { id, name, type: "video"|"audio", clips: [clip], hidden?, muted?, solo?, locked? }
clip:    { id, type, name, start, dur, props }      // seconds; start >= 0, dur > 0
asset:   { id, type: "audio"|"image", name, file, duration? | width?, height? }
```

- Video tracks: the **first** track in `tracks` is drawn **in front**. Only one clip per track is visible at a time, so clips on one track must not overlap — put simultaneous elements on different tracks.
- Coordinates are project pixels (origin top-left). Times are seconds on the timeline.
- Character clips on the same track that touch end-to-start are treated as one performance (pose changes get a card-flip transition).

### Clip types and props

All visual clips accept `opacity` (0–1), `fadeIn`, `fadeOut` (seconds).

| type | props |
| --- | --- |
| `background` | Moving checker tiles: `colorA`, `colorB`, `tile` (px), `tileRadius`, `speed` (px/s), `angle` (deg, direction of travel) |
| `solid` | Full-frame colour: `color` (use with `fadeIn` for fade to black) |
| `bubble` | Speech bubble: `text`, `x`, `y`, `w`, `h`, `tailX`, `tailY` (tail tip; omit for no tail), `tailWidth`, `fontSize`, `lineHeight`, `textColor`, `align` (left/center/right), `valign` (middle/top), `padding`, `bg`, `border`, `borderWidth`, `radius`, `shadow`, `pop` (pop-in), `typewriter`, `cps`, `speaker`, `originalText` (transcript before edits) |
| `nameplate` | `text`, `fontSize`, `subText` (second line), `subFontSize`, `x`, `y` (centre), `bg`, `textColor`, `stroke`, `strokeWidth`, `border`, `borderWidth`, `radius`, `padX`, `padY`, `shadow` |
| `text` | Caption: `text`, `fontSize`, `x`, `y`, `align`, `color`, `stroke`, `strokeWidth` |
| `character` | Bundled character, waist-up: `pose` (`talk`, `surprised`, `smile`, `think`, `wave`), `x` (body centre), `y` (cut line), `scale`, `flip`, `cropBottom`, `lipSync` (audio **track** id that drives the mouth), `speakThreshold`, `openThreshold`, `bob`, `intro` (`none`/`popup`), `introDelay`, `introDur`, `flipTransition`, `flipDur`, `phase` |
| `image` | `asset` (image asset id), `x`, `y` (centre), `scale` |
| `audio` | On audio tracks only: `asset` (audio asset id), `offset` (seconds into the source), `gain`, `fadeIn`, `fadeOut` |

## Rules

- Edit only the project the user is working on; do not delete projects, assets, renders or history unless asked.
- Keep the user's manual work: change only what the request needs, and keep clip IDs stable when you can (update instead of delete + add).
- Text in bubbles is shown as written; insert line breaks with `\n` only where the user wants them.
- Exports are heavy (GPU host); start one only on request and poll `/api/jobs/:id` until it finishes.
