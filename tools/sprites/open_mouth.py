"""Create open-mouth variants smile_open (talk mouth) and think_open (surprised mouth) by patch transplant."""
import json
import numpy as np
from PIL import Image
d = 'work/sprites'
def load(n): return np.asarray(Image.open(f'{d}/{n}.png').convert('RGBA')).astype(np.float32)
def transplant(dst_name, src_name, src_box, dst_center, out):
    dst, src = load(dst_name), load(src_name)
    x0, y0, x1, y1 = src_box
    patch = src[y0:y1, x0:x1, :3]
    h, w = patch.shape[:2]
    yy, xx = np.mgrid[0:h, 0:w]
    r = np.sqrt(((xx - (w - 1) / 2) / (w / 2)) ** 2 + ((yy - (h - 1) / 2) / (h / 2)) ** 2)
    alpha = np.clip((1.0 - r) / 0.35, 0, 1)[..., None]
    ring = (r > 0.8) & (r < 1.0)
    cx, cy = dst_center
    tx0, ty0 = int(round(cx - w / 2)), int(round(cy - h / 2))
    region = dst[ty0:ty0 + h, tx0:tx0 + w, :3]
    patch = patch + (region[ring].mean(0) - patch[ring].mean(0))  # skin tone match
    dst[ty0:ty0 + h, tx0:tx0 + w, :3] = region * (1 - alpha) + patch * alpha
    Image.fromarray(np.clip(dst, 0, 255).astype(np.uint8), 'RGBA').save(f'{d}/{out}.png', optimize=True)
transplant('smile', 'talk', (289, 245, 329, 271), (243, 256), 'smile_open')
transplant('think', 'surprised', (226, 250, 249, 270), (233, 251), 'think_open')
meta = json.load(open(f'{d}/poses.json'))
for m in meta:
    if m['id'] in ('smile', 'think'): m['open'] = m['id'] + '_open.png'
json.dump(meta, open(f'{d}/poses.json', 'w'), indent=1)
c = Image.new('RGBA', (960, 400), (255, 0, 255, 255))
for i, n in enumerate(['smile', 'smile_open', 'think', 'think_open']):
    s = Image.open(f'{d}/{n}.png'); cx = 243 if 'smile' in n else 233
    c.alpha_composite(s.crop((cx - 30, 225, cx + 30, 300)).resize((240, 300), Image.LANCZOS), (i * 240, 0))
c.save('work/open_debug.png')
