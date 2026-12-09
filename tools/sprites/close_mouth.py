"""Create mouth-closed variants of open-mouth poses (for lip flap) and anchors."""
import json, sys
import numpy as np
from PIL import Image, ImageDraw, ImageFilter
from scipy import ndimage as ndi
d = sys.argv[1]
meta = json.load(open(f"{d}/poses.json"))
centers = [272, 812, 1360, 1900, 2450]
dbg = []
for i, m in enumerate(meta):
    s = Image.open(f"{d}/{m['file']}").convert("RGBA")
    a = np.asarray(s).astype(int)
    # anchor x = center of opaque pixels on skirt row
    row = np.where(a[1150, :, 3] > 128)[0]
    m["anchorX"] = int((row[0] + row[-1]) / 2)
    m["faceCX"] = centers[i] - m["srcX"]
    if m["id"] not in ("surprised", "talk", "wave"):
        continue
    cx = m["faceCX"]
    x0, x1, y0, y1 = cx - 30, cx + 45, 236, 274
    reg = a[y0:y1, x0:x1]
    R, G, B = reg[..., 0], reg[..., 1], reg[..., 2]
    mouth = ((R - G > 60) & (G < 175)) | ((R < 140) & (G < 100))
    lab, n = ndi.label(mouth)
    if n == 0:
        print("no mouth", m["id"]); continue
    pink = (R - G > 60) & (G > 100) & (G < 175)
    sizes = ndi.sum(pink, lab, range(1, n + 1))
    k = int(np.argmax(sizes)) + 1
    comp = ndi.binary_dilation(lab == k, iterations=3)
    ys, xs = np.where(comp)
    by0, by1, bx0, bx1 = ys.min(), ys.max(), xs.min(), xs.max()
    ring = ndi.binary_dilation(comp, iterations=4) & ~comp
    skin = reg[ring][:, :3].mean(0)
    out = np.asarray(s).copy()
    sub = out[y0:y1, x0:x1]
    # soft fill
    soft = ndi.gaussian_filter(comp.astype(float), 1.2)
    soft = np.clip(soft * 1.6, 0, 1)
    for c in range(3):
        sub[..., c] = (sub[..., c] * (1 - soft) + skin[c] * soft).astype(np.uint8)
    out[y0:y1, x0:x1] = sub
    img = Image.fromarray(out, "RGBA")
    dr = ImageDraw.Draw(img)
    w = bx1 - bx0
    mx = x0 + (bx0 + bx1) / 2
    my = y0 + by0 + (by1 - by0) * 0.45
    hw = max(7, w * 0.38)
    dr.arc((mx - hw, my - hw * 0.55, mx + hw, my + hw * 0.35), 25, 155, fill=(120, 55, 50, 255), width=3)
    img.save(f"{d}/{m['id']}_closed.png", optimize=True)
    m["closed"] = f"{m['id']}_closed.png"
    m["mouthBox"] = [int(x0 + bx0), int(y0 + by0), int(x0 + bx1), int(y0 + by1)]
    dbg.append((img.crop((cx - 110, 120, cx + 110, 280)), s.crop((cx - 110, 120, cx + 110, 280))))
json.dump(meta, open(f"{d}/poses.json", "w"), indent=1)
c = Image.new("RGBA", (220 * len(dbg), 320), (255, 0, 255, 255))
for i, (a1, a0) in enumerate(dbg):
    c.alpha_composite(a0, (i * 220, 0)); c.alpha_composite(a1, (i * 220, 160))
c.resize((c.width * 2, c.height * 2)).save("work/mouth_debug.png")
print(json.dumps(meta, indent=0))
