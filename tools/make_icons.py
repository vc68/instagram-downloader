# -*- coding: utf-8 -*-
"""
生成插件图标：Instagram 品牌渐变圆角方块 + 白色下载箭头。
只用 Python 标准库（zlib + struct），4x 超采样抗锯齿。
"""
import math
import os
import struct
import zlib

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(_ROOT, "src", "icons")

STOPS = [
    (0.00, (0xF0, 0x94, 0x33)),
    (0.50, (0xDC, 0x27, 0x43)),
    (1.00, (0xBC, 0x18, 0x88)),
]

# 归一化坐标下的图形定义 (x1, y1, x2, y2)
STEM = (0.500, 0.185, 0.500, 0.545)
HEAD_L = (0.305, 0.360, 0.500, 0.560)
HEAD_R = (0.695, 0.360, 0.500, 0.560)
TRAY = (0.275, 0.745, 0.725, 0.745)

HALF_TH = 0.045          # 笔画半宽
CORNER_R = 0.235         # 圆角半径（占边长比例）
SS = 4                   # 超采样倍数


def lerp(a, b, t):
    return a + (b - a) * t


def gradient(t):
    t = 0.0 if t < 0.0 else (1.0 if t > 1.0 else t)
    for i in range(len(STOPS) - 1):
        t0, c0 = STOPS[i]
        t1, c1 = STOPS[i + 1]
        if t <= t1:
            k = 0.0 if t1 == t0 else (t - t0) / (t1 - t0)
            return (lerp(c0[0], c1[0], k), lerp(c0[1], c1[1], k), lerp(c0[2], c1[2], k))
    return STOPS[-1][1]


def in_round_rect(x, y, r):
    cx = min(max(x, r), 1.0 - r)
    cy = min(max(y, r), 1.0 - r)
    dx, dy = x - cx, y - cy
    return dx * dx + dy * dy <= r * r


def seg_dist(px, py, x1, y1, x2, y2):
    vx, vy = x2 - x1, y2 - y1
    wx, wy = px - x1, py - y1
    l2 = vx * vx + vy * vy
    t = 0.0 if l2 == 0 else max(0.0, min(1.0, (wx * vx + wy * vy) / l2))
    return math.hypot(px - (x1 + t * vx), py - (y1 + t * vy))


def in_arrow(x, y):
    return (
        seg_dist(x, y, *STEM) <= HALF_TH
        or seg_dist(x, y, *HEAD_L) <= HALF_TH
        or seg_dist(x, y, *HEAD_R) <= HALF_TH
        or seg_dist(x, y, *TRAY) <= HALF_TH
    )


def render(size):
    px = bytearray(size * size * 4)
    n = SS * SS
    inv = 1.0 / size

    for iy in range(size):
        for ix in range(size):
            inside = 0
            rr = gg = bb = 0.0
            for sy in range(SS):
                y = (iy + (sy + 0.5) / SS) * inv
                for sx in range(SS):
                    x = (ix + (sx + 0.5) / SS) * inv
                    if not in_round_rect(x, y, CORNER_R):
                        continue
                    inside += 1
                    if in_arrow(x, y):
                        rr += 255.0
                        gg += 255.0
                        bb += 255.0
                    else:
                        c = gradient((x + y) * 0.5)
                        rr += c[0]
                        gg += c[1]
                        bb += c[2]
            o = (iy * size + ix) * 4
            if inside == 0:
                continue
            a = inside / n
            px[o] = int(round(rr / inside))
            px[o + 1] = int(round(gg / inside))
            px[o + 2] = int(round(bb / inside))
            px[o + 3] = int(round(a * 255))
    return bytes(px)


def write_png(path, size, rgba):
    raw = bytearray()
    stride = size * 4
    for y in range(size):
        raw.append(0)  # filter type 0
        raw += rgba[y * stride:(y + 1) * stride]
    comp = zlib.compress(bytes(raw), 9)

    def chunk(tag, data):
        return (
            struct.pack(">I", len(data))
            + tag
            + data
            + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
        )

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    blob = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", comp)
        + chunk(b"IEND", b"")
    )
    with open(path, "wb") as f:
        f.write(blob)
    return len(blob)


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    for size in (16, 48, 128):
        data = render(size)
        p = os.path.join(OUT_DIR, "icon%d.png" % size)
        n = write_png(p, size, data)
        print("wrote %s (%d bytes)" % (p, n))


if __name__ == "__main__":
    main()
