"""Draws Kybern's artwork, the waves: white sky, blue, near-black, with film grain. Each size gets grain of its own, so none
is a scaled copy that shimmers. The middle stays blue, because the update notice puts a white logo there.

    python3 -m venv /tmp/waves && /tmp/waves/bin/pip install numpy pillow && /tmp/waves/bin/python scripts/waves-artwork.py
"""
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SKY, MIST, SEA, DEEP = (np.array(c, float) for c in ((250, 251, 255), (164, 194, 255), (52, 112, 250), (13, 20, 17)))


def smooth(x):
    x = np.clip(x, 0, 1)
    return x * x * x * (x * (x * 6 - 15) + 10)


def picture(w, h, seed=7, grain=.13):
    y, x = np.mgrid[0:h, 0:w]
    x, y = (x + .5) / w, (y + .5) / h
    wave = lambda base, amp, phase: base + amp * (np.sin(2 * np.pi * (x * .92 + phase)) + .28 * np.sin(2 * np.pi * (x * 1.9 + phase * 1.7)))
    img = np.broadcast_to(SKY, (h, w, 3)).copy()
    for color, base, amp, phase, soft in ((MIST, .20, .10, .12, .26), (SEA, .34, .125, .06, .24), (DEEP, .80, .115, .62, .23)):
        a = smooth((y - wave(base, amp, phase)) / soft + .5)[..., None]
        img = img * (1 - a) + color * a
    n = np.random.default_rng(seed).normal(0, grain, (h, w, 1))
    v = img / 255
    # Overlay: the grain shows in the blue and leaves white and black clean.
    v = np.where(v < .5, 2 * v * (.5 + n), 1 - 2 * (1 - v) * (.5 - n))
    return Image.fromarray((np.clip(v, 0, 1) * 255 + .5).astype('uint8'))

if __name__ == '__main__':
    # 64 colours are enough under the grain and keep the PNG under a megabyte.
    big = picture(1600, 975).quantize(64, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)
    big.save(ROOT / 'assets/release-background.png', optimize=True)
    picture(768, 468, grain=.095).save(ROOT / 'apps/gpuix/src/assets/release-artwork.jpg', quality=88)
    picture(420, 256, grain=.08).save(ROOT / 'apps/gpuix/src/assets/release-artwork-card.jpg', quality=88)
