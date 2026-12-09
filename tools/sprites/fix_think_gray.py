import numpy as np
from PIL import Image
from scipy import ndimage as ndi
for n in ['think', 'think_open']:
    p = f'work/sprites/{n}.png'
    a = np.asarray(Image.open(p).convert('RGBA')).copy()
    x0, x1, y0, y1 = 300, 420, 240, 360
    reg = a[y0:y1, x0:x1].astype(int)
    mx, mn = reg[..., :3].max(2), reg[..., :3].min(2)
    gray = (mx - mn < 30) & (mn > 80) & (mx < 210) & (reg[..., 3] > 0)
    lab, k = ndi.label(gray)
    if k:
        sizes = ndi.sum(gray, lab, range(1, k + 1)); big = np.argmax(sizes) + 1
        m = ndi.binary_dilation(lab == big, iterations=2)
        print(n, 'removed', int(m.sum()), 'bbox', np.argwhere(m).min(0) + [y0, x0], np.argwhere(m).max(0) + [y0, x0])
        a[y0:y1, x0:x1, 3][m] = 0
    Image.fromarray(a, 'RGBA').save(p, optimize=True)
s = Image.open('work/sprites/think.png'); bg = Image.new('RGBA', s.size, (255, 0, 255, 255)); bg.alpha_composite(s)
bg.crop((240, 200, 460, 420)).resize((440, 440)).save('work/think_fix.png')
