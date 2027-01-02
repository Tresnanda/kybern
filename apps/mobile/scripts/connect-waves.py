"""Draws the waves behind the phone's first screen: the family of `scripts/waves-artwork.py`, upright, by day and by night.
The sky holds the headline and the dark ground the buttons, so text never stands on the blue.

    python3 -m venv /tmp/waves && /tmp/waves/bin/pip install numpy pillow && /tmp/waves/bin/python apps/mobile/scripts/connect-waves.py
"""
from pathlib import Path

import numpy as np
from PIL import Image

OUT = Path(__file__).resolve().parent.parent / 'assets/connect'
DAY = ((255, 255, 255), (164, 194, 255), (52, 112, 250), (13, 20, 17))
NIGHT = ((24, 24, 24), (30, 58, 122), (52, 112, 250), (13, 15, 15))


def smooth(x):
    x = np.clip(x, 0, 1)
    return x * x * x * (x * (x * 6 - 15) + 10)


def picture(w, h, colors, seed=7, grain=.1):
    sky, *rest = (np.array(c, float) for c in colors)
    y, x = np.mgrid[0:h, 0:w]
    x, y = (x + .5) / w, (y + .5) / h
    wave = lambda base, amp, phase: base + amp * (np.sin(2 * np.pi * (x * .8 + phase)) + .28 * np.sin(2 * np.pi * (x * 1.7 + phase * 1.7)))
    img = np.broadcast_to(sky, (h, w, 3)).copy()
    for color, base, amp, phase, soft in zip(rest, (.43, .52, .735), (.045, .05, .05), (.16, .08, .6), (.17, .15, .14)):
        a = smooth((y - wave(base, amp, phase)) / soft + .5)[..., None]
        img = img * (1 - a) + color * a
    n = np.random.default_rng(seed).normal(0, grain, (h, w, 1))
    v = img / 255
    v = np.where(v < .5, 2 * v * (.5 + n), 1 - 2 * (1 - v) * (.5 - n))
    return Image.fromarray((np.clip(v, 0, 1) * 255 + .5).astype('uint8'))


if __name__ == '__main__':
    OUT.mkdir(exist_ok=True)
    for name, colors in (('waves-day', DAY), ('waves-night', NIGHT)):
        picture(900, 1950, colors).save(OUT / f'{name}.jpg', quality=80, optimize=True)
