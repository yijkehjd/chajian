#!/usr/bin/env python3
"""离线生成扩展所需 PNG 图标（16/48/128），仅依赖 Python 标准库。

用法：python3 tools/generate_icons.py
"""
import math
import os
import struct
import zlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, 'icons')


def clamp(value, lo=0.0, hi=1.0):
    return max(lo, min(hi, value))


def sd_round_rect(px, py, cx, cy, hw, hh, radius):
    qx = abs(px - cx) - hw + radius
    qy = abs(py - cy) - hh + radius
    return math.hypot(max(qx, 0.0), max(qy, 0.0)) + min(max(qx, qy), 0.0) - radius


def sd_segment(px, py, ax, ay, bx, by):
    dx, dy = bx - ax, by - ay
    t = clamp(((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy))
    return math.hypot(px - ax - t * dx, py - ay - t * dy)


def write_png(width, height, rgba):
    def chunk(tag, data):
        return (struct.pack('>I', len(data)) + tag + data +
                struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff))

    raw = b''.join(b'\x00' + rgba[y * width * 4:(y + 1) * width * 4] for y in range(height))
    return (b'\x89PNG\r\n\x1a\n' +
            chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 6, 0, 0, 0)) +
            chunk(b'IDAT', zlib.compress(raw, 9)) +
            chunk(b'IEND', b''))


def make_icon(size, supersample=4):
    out = bytearray()
    aa = 1.0 / (size * supersample)
    for y in range(size):
        for x in range(size):
            r_acc = g_acc = b_acc = a_acc = 0.0
            for sy in range(supersample):
                for sx in range(supersample):
                    px = (x + (sx + 0.5) / supersample) / size
                    py = (y + (sy + 0.5) / supersample) / size
                    a_bg = clamp(0.5 - sd_round_rect(px, py, 0.5, 0.5, 0.5, 0.5, 0.22) / aa)
                    if a_bg <= 0:
                        continue
                    t = clamp(py)
                    rr = 0.231 + (0.145 - 0.231) * t
                    gg = 0.510 + (0.306 - 0.510) * t
                    bb = 0.965 + (0.847 - 0.965) * t

                    a_circle = clamp(0.5 - (math.hypot(px - 0.5, py - 0.5) - 0.285) / aa)
                    rr = rr * (1 - a_circle) + a_circle
                    gg = gg * (1 - a_circle) + a_circle
                    bb = bb * (1 - a_circle) + a_circle

                    d1 = sd_segment(px, py, 0.375, 0.505, 0.465, 0.595)
                    d2 = sd_segment(px, py, 0.465, 0.595, 0.635, 0.405)
                    a_check = clamp(0.5 - (min(d1, d2) - 0.045) / aa)
                    rr = rr * (1 - a_check) + 0.114 * a_check
                    gg = gg * (1 - a_check) + 0.306 * a_check
                    bb = bb * (1 - a_check) + 0.847 * a_check

                    a_dot = clamp(0.5 - (math.hypot(px - 0.79, py - 0.21) - 0.055) / aa)
                    rr = rr * (1 - a_dot) + a_dot
                    gg = gg * (1 - a_dot) + a_dot
                    bb = bb * (1 - a_dot) + a_dot

                    r_acc += rr * a_bg
                    g_acc += gg * a_bg
                    b_acc += bb * a_bg
                    a_acc += a_bg
            alpha = a_acc / (supersample * supersample)
            if alpha > 0:
                r, g, b = r_acc / a_acc, g_acc / a_acc, b_acc / a_acc
            else:
                r = g = b = 0.0
            out.extend([
                int(clamp(r) * 255 + 0.5),
                int(clamp(g) * 255 + 0.5),
                int(clamp(b) * 255 + 0.5),
                int(clamp(alpha) * 255 + 0.5),
            ])
    return write_png(size, size, bytes(out))


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    for size in (16, 48, 128):
        path = os.path.join(OUT_DIR, 'icon%d.png' % size)
        with open(path, 'wb') as fp:
            fp.write(make_icon(size))
        print('generated', path)


if __name__ == '__main__':
    main()
