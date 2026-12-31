#!/usr/bin/env python3
"""Generate Cell Block V2 icons with stdlib only.

Default: PWA icons www/icons/icon-192.png + icon-512.png (run by CI before
deploy/APK sync, repo stays text-only).
--android: after `cap sync`, replace the generic Capacitor launcher icons
in android/app/src/main/res/mipmap-* and splash drawables with the Cell
Block V2 icon (prison bars + amber padlock on dark) and dark splash.
Safe to run locally: python3 tools/make-icons.py [--android]
"""
import os, struct, sys, zlib

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")


def _chunk(tag, data):
    c = struct.pack(">I", len(data)) + tag + data
    return c + struct.pack(">I", zlib.crc32(tag + data) & 0xffffffff)


def write_png(path, size, pixel, height=None):
    height = height or size
    rows = []
    for y in range(height):
        row = bytearray([0])
        for x in range(size):
            row += bytes(pixel(x, y, size, height))
        rows.append(bytes(row))
    ihdr = struct.pack(">IIBBBBB", size, height, 8, 2, 0, 0, 0)
    data = (b"\x89PNG\r\n\x1a\n" + _chunk(b"IHDR", ihdr)
            + _chunk(b"IDAT", zlib.compress(b"".join(rows), 6))
            + _chunk(b"IEND", b""))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data)
    print("wrote", path, size, "x", height)


def icon_pixel(x, y, w, h=None):
    """Prison bars + amber padlock on dark, amber frame. Square canvas."""
    size = w
    u, v = x / size, y / size
    r, g, b = 11, 14, 19
    d = ((u - 0.5) ** 2 + (v - 0.5) ** 2) ** 0.5
    lift = max(0, int(26 * (1 - d * 1.6)))
    r, g, b = r + lift // 2, g + lift // 2, b + lift
    m = 0.0625
    if u < m or u >= 1 - m or v < m or v >= 1 - m:
        return (245, 158, 11)
    bar = 0.018
    for i in range(1, 6):
        if abs(u - i / 6) < bar and 0.125 < v < 0.875:
            r, g, b = 156, 163, 175
    for fy in (0.30, 0.70):
        if abs(v - fy) < bar and 0.125 < u < 0.875:
            r, g, b = 107, 114, 128
    cx, cy = 0.5, 0.44
    dist = ((u - cx) ** 2 + (v - cy) ** 2) ** 0.5
    if 0.105 < dist < 0.155 and v < cy + 0.02:
        r, g, b = 245, 158, 11
    if 0.335 < u < 0.665 and 0.44 < v < 0.75:
        cu = min(u - 0.335, 0.665 - u)
        cv = min(v - 0.44, 0.75 - v)
        if cu + cv > 0.035:
            r, g, b = 245, 158, 11
            if u > 0.56:
                r, g, b = 217, 119, 6
    kd = ((u - 0.5) ** 2 + (v - 0.575) ** 2) ** 0.5
    if kd < 0.042 or (0.482 < u < 0.518 and 0.575 < v < 0.665):
        r, g, b = 26, 18, 6
    return (r, g, b)


def splash_pixel(w, h):
    side = int(min(w, h) * 0.38)
    ox, oy = (w - side) // 2, (h - side) // 2

    def px(x, y, _w, _h):
        if ox <= x < ox + side and oy <= y < oy + side:
            return icon_pixel(x - ox, y - oy, side)
        return (11, 14, 19)
    return px


def png_size(path):
    with open(path, "rb") as f:
        head = f.read(24)
    if head[:8] != b"\x89PNG\r\n\x1a\n":
        return None
    return struct.unpack(">II", head[16:24])


def make_pwa():
    icons = os.path.join(ROOT, "www", "icons")
    write_png(os.path.join(icons, "icon-192.png"), 192, icon_pixel)
    write_png(os.path.join(icons, "icon-512.png"), 512, icon_pixel)


MIPMAP_SIZES = {"mdpi": 48, "hdpi": 72, "xhdpi": 96, "xxhdpi": 144, "xxxhdpi": 192}


def make_android():
    res = os.path.join(ROOT, "android", "app", "src", "main", "res")
    if not os.path.isdir(res):
        print("android res not found; skipping launcher icons")
        return
    for density, size in MIPMAP_SIZES.items():
        folder = os.path.join(res, "mipmap-" + density)
        if not os.path.isdir(folder):
            continue
        for name in ("ic_launcher.png", "ic_launcher_round.png",
                     "ic_launcher_foreground.png"):
            write_png(os.path.join(folder, name), size, icon_pixel)
    bg = os.path.join(res, "values", "ic_launcher_background.xml")
    if os.path.exists(bg):
        with open(bg, "w") as f:
            f.write('<?xml version="1.0" encoding="utf-8"?>\n<resources>\n'
                    '    <color name="ic_launcher_background">#0B0E13</color>\n'
                    '</resources>\n')
        print("wrote", bg)
    for folder in sorted(os.listdir(res)):
        if not folder.startswith("drawable"):
            continue
        splash = os.path.join(res, folder, "splash.png")
        if os.path.exists(splash):
            dims = png_size(splash)
            if dims:
                write_png(splash, dims[0], splash_pixel(dims[0], dims[1]),
                          height=dims[1])


if __name__ == "__main__":
    if "--android" in sys.argv:
        make_android()
    else:
        make_pwa()
