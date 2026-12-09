// The frontend is dependency-free ES modules: the build copies src/ into dist/ (the PlugTray app)
// and into server/app/ (the same UI served by the backend at /app/).
// VIDEO_EDITOR_API_URL, if set, is written to config.json as the default backend URL.
import { cpSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('..', import.meta.url));
const config = JSON.stringify({ apiUrl: process.env.VIDEO_EDITOR_API_URL || '' }, null, 1) + '\n';
for (const out of ['dist', 'server/app']) {
  rmSync(root + out, { recursive: true, force: true });
  mkdirSync(root + out, { recursive: true });
  cpSync(root + 'src', root + out, { recursive: true });
  writeFileSync(root + out + '/config.json', config);
}
console.log('dist/ and server/app/ ready' + (process.env.VIDEO_EDITOR_API_URL ? ` (backend ${process.env.VIDEO_EDITOR_API_URL})` : ''));
