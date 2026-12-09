"""Extract the 5 character poses from the sticker sheet into transparent PNGs.

Background = gray texture connected to the image border (the white sticker
outline separates it from the character), plus enclosed gray "holes"
(e.g. between the waving hand and the head).
"""
import json
import sys

import numpy as np
from PIL import Image
from scipy import ndimage as ndi

src, outdir = sys.argv[1], sys.argv[2]
im = Image.open(src).convert("RGB")
a = np.asarray(im).astype(np.int16)
H, W, _ = a.shape
mx, mn = a.max(2), a.min(2)
white = (mn > 200) & (mx - mn < 40)

# flood fill non-white from border
nonwhite = ~white
lab, n = ndi.label(nonwhite)
border = set(np.unique(np.concatenate([lab[0], lab[-1], lab[:, 0], lab[:, -1]]))) - {0}
bg = np.isin(lab, list(border))

# enclosed gray holes: low saturation mid gray, sizeable, mostly surrounded by white
gray = (mx - mn < 28) & (mn > 70) & (mx < 200) & ~bg
glab, gn = ndi.label(gray)
sizes = ndi.sum(np.ones_like(glab), glab, range(1, gn + 1))
for i, s in enumerate(sizes, start=1):
    if s < 300:
        continue
    comp = glab == i
    ring = ndi.binary_dilation(comp, iterations=3) & ~comp
    if white[ring].mean() > 0.35:
        bg |= comp

fg = ~bg
fg = ndi.binary_opening(fg, iterations=1)
# keep only big components
flab, fn = ndi.label(fg)
fs = ndi.sum(np.ones_like(flab), flab, range(1, fn + 1))
keep = [i + 1 for i, s in enumerate(fs) if s > 20000]
fg = np.isin(flab, keep)

alpha = (fg * 255).astype(np.uint8)
alpha = np.asarray(Image.fromarray(alpha).filter(__import__("PIL.ImageFilter").ImageFilter.GaussianBlur(0.8)))
rgba = np.dstack([np.asarray(im), alpha])

# split into poses by column gaps
cols = fg.any(0)
segs, inside, start = [], False, 0
for x, c in enumerate(cols):
    if c and not inside:
        inside, start = True, x
    elif not c and inside:
        inside = False
        segs.append((start, x))
if inside:
    segs.append((start, W))
segs = [s for s in segs if s[1] - s[0] > 150]
meta = []
names = ["surprised", "smile", "talk", "think", "wave"]
for i, (x0, x1) in enumerate(segs):
    rows = np.where(fg[:, x0:x1].any(1))[0]
    y0, y1 = rows[0], rows[-1] + 1
    crop = Image.fromarray(rgba[y0:y1, x0:x1], "RGBA")
    name = names[i] if i < len(names) else f"pose{i}"
    crop.save(f"{outdir}/{name}.png", optimize=True)
    meta.append({"id": name, "file": f"{name}.png", "w": x1 - x0, "h": int(y1 - y0), "srcX": int(x0), "srcY": int(y0)})
json.dump(meta, open(f"{outdir}/poses.json", "w"), indent=1)
print(json.dumps(meta))
