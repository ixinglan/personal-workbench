#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""烘焙「活字校样」同色系像素背景（亮/暗两张静态 PNG）。

技法来自用户级 skill `pixel-bg-baker`：限色板 + Bayer 8x8 有序抖动 +
低分辨率最近邻放大，硬像素边直接烘焙进 PNG，运行时零 JS / 零 Canvas / 零 blur。
本脚本只替换了色板与场景配色：默认技能是蓝天绿草（高饱和蓝青），
与本项目纸绿 #E7E9E0 / 墨黑 #1A1F1A / 橄榄 #4E5C00 的调性冲突，
这里改成同一套低饱和「纸绿 → 橄榄 → 墨绿」单色阶风景，
保证「背景图效果」到位而配色仍与界面一致。

产物：web/public/assets/bg/pixel-light.png / pixel-dark.png
由 Vite 原样复制进 dist/assets/bg/，后端已 mount /assets，无需改路由。

依赖：Pillow
用法：python3 scripts/bake_pixel_bg.py [--out web/public/assets/bg]
"""
import argparse
import math
import random
from pathlib import Path

from PIL import Image

BAYER = [
    [0, 48, 12, 60, 3, 51, 15, 63],
    [32, 16, 44, 28, 35, 19, 47, 31],
    [8, 56, 4, 52, 11, 59, 7, 55],
    [40, 24, 36, 20, 43, 27, 39, 23],
    [2, 50, 14, 62, 1, 49, 13, 61],
    [34, 18, 46, 30, 33, 17, 45, 29],
    [10, 58, 6, 54, 9, 57, 5, 53],
    [42, 26, 38, 22, 41, 25, 37, 21],
]

# 亮色板：纸白 → 纸绿 → 淡橄榄 → 橄榄 → 墨绿 → 墨黑。
# 全部取自 styles.css 现有 token 或其邻近过渡色，无蓝、无高饱和色相。
LIGHT = [
    (250, 250, 245),  # --color-surface-2
    (242, 243, 236),  # --color-surface
    (231, 233, 224),  # --color-bg
    (222, 225, 214),  # --color-surface-3
    (226, 228, 212),  # --color-accent-soft
    (201, 206, 194),  # --color-border
    (178, 186, 160),
    (150, 160, 124),
    (122, 132, 92),
    (96, 108, 66),
    (78, 92, 0),      # --color-accent 橄榄
    (84, 94, 83),     # --color-muted
    (48, 62, 40),
    (26, 31, 26),     # --color-text 墨黑
]

# 暗色板：整条色阶都落在墨绿/墨黑区间（不放大面积高光），
# 这样配合 veil 后仍是 #0F1210 墨底，白色文字对比度不受影响。
# 明暗层次靠 14 级深阶 + 抖动网点体现，而不是靠亮色块。
DARK = [
    (74, 82, 66),
    (64, 72, 58),
    (56, 64, 50),
    (48, 58, 50),     # --color-surface-3 (dark)
    (42, 50, 42),
    (37, 45, 39),     # --color-surface-2 (dark)
    (32, 39, 34),
    (28, 34, 30),     # --color-surface (dark)
    (24, 29, 26),
    (20, 25, 22),
    (15, 18, 16),     # --color-bg (dark)
    (12, 16, 13),
    (9, 12, 10),
    (6, 9, 7),
]

CLOUDS = [
    (0.24, 0.30, 0.16, 0.045, 0.66),
    (0.55, 0.20, 0.12, 0.032, 0.46),
    (0.86, 0.42, 0.15, 0.040, 0.56),
    (0.10, 0.48, 0.13, 0.035, 0.42),
]


def mix(a, b, t):
    return tuple(a[i] * (1 - t) + b[i] * t for i in range(3))


def make_noise(w, h, seed):
    rng = random.Random(seed)
    return [[rng.gauss(0, 0.035) for _ in range(w)] for _ in range(h)]


def scene(u, v, x, y, noise):
    """纸绿调风景：淡纸天空 → 灰绿远山 → 橄榄草坡（低饱和单色阶）。"""
    # 天空：顶部淡纸绿，地平线附近趋近纸白
    t = min(max(v / 0.72, 0), 1)
    c = mix((204, 211, 194), (247, 248, 240), t)

    # 偏右上一点柔和暖光，只做明暗变化，不画实体太阳
    glow = math.exp(-(((u - 0.72) / 0.26) ** 2 + ((v - 0.34) / 0.34) ** 2))
    c = mix(c, (226, 228, 212), 0.20 * glow)

    # 云：软边高斯椭圆，纸白
    for cx, cy, rx, ry, a in CLOUDS:
        k = math.exp(-(((u - cx) / rx) ** 2 + ((v - cy) / ry) ** 2))
        c = mix(c, (250, 250, 245), a * k)

    # 远山：正弦起伏的灰绿剪影
    ridge = 0.615 + 0.030 * math.sin(6 * math.pi * u + 0.4) + 0.016 * math.sin(13 * math.pi * u)
    if v > ridge:
        c = mix(c, (120, 132, 108), 0.60)

    # 前景草坡：淡橄榄压到墨绿，叠细纹与噪声，抖动后成草的颗粒
    slope = 0.735 + 0.045 * math.sin(3 * math.pi * u + 0.6) + 0.018 * math.sin(9 * math.pi * u)
    if v > slope:
        g = min(max((v - slope) / (1 - slope + 1e-6), 0), 1)
        tex = 0.055 * math.sin(u * 190 + v * 60) + noise[y][x]
        c = tuple(vv * (1 + tex) for vv in mix((150, 162, 118), (30, 44, 30), g))
    return c


def nearest(rgb, palette):
    best, bi = 1e18, 0
    for i, p in enumerate(palette):
        d = (rgb[0] - p[0]) ** 2 + (rgb[1] - p[1]) ** 2 + (rgb[2] - p[2]) ** 2
        if d < best:
            best, bi = d, i
    return palette[bi]


def bake(name, palette, out_dir, w, h, scale, jitter, noise, tone=None):
    low = Image.new('RGB', (w, h))
    px = low.load()
    for y in range(h):
        v = y / h
        for x in range(w):
            u = x / w
            c = scene(u, v, x, y, noise)
            if tone is not None:
                # 强压暗：把亮纸天空压进墨绿区间，避免出现大面积亮橄榄色块
                c = tuple(c[i] * tone + (6, 10, 8)[i] * (1 - tone) for i in range(3))
            j = (BAYER[y % 8][x % 8] / 64.0 - 0.5) * jitter
            px[x, y] = nearest((c[0] + j, c[1] + j, c[2] + j), palette)

    big = low.resize((w * scale, h * scale), Image.NEAREST)
    idx = big.quantize(colors=16, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)
    out_dir.mkdir(parents=True, exist_ok=True)
    path = out_dir / f'pixel-{name}.png'
    idx.save(path, optimize=True)
    colors = len(idx.getcolors(maxcolors=256) or [])
    print(f'{name:5s} -> {path}  {big.size[0]}x{big.size[1]}  {colors} colors  '
          f'{path.stat().st_size / 1024:.1f} KB')


def main():
    ap = argparse.ArgumentParser(description='烘焙「活字校样」同色系像素背景')
    default_out = Path(__file__).resolve().parent.parent / 'web' / 'public' / 'assets' / 'bg'
    ap.add_argument('--out', type=Path, default=default_out)
    ap.add_argument('--width', type=int, default=400)
    ap.add_argument('--height', type=int, default=250)
    ap.add_argument('--scale', type=int, default=4)
    ap.add_argument('--jitter', type=float, default=44)
    ap.add_argument('--seed', type=int, default=7)
    args = ap.parse_args()

    noise = make_noise(args.width, args.height, args.seed)
    bake('light', LIGHT, args.out, args.width, args.height, args.scale, args.jitter, noise)
    bake('dark', DARK, args.out, args.width, args.height, args.scale, args.jitter, noise, tone=0.42)


if __name__ == '__main__':
    main()
