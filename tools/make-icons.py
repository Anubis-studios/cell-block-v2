#!/usr/bin/env python3
"""Generate PWA icons (192/512 PNG) with stdlib only. Run by CI before deploy/APK sync,
so the repo stays text-only. Safe to run locally too: python3 tools/make-icons.py"""
import os, struct, zlib

def png(path, size):
    rows = []
    for y in range(size):
        row = bytearray([0])
        for x in range(size):
            # dark cell background with subtle vignette
            r, g, b = 11, 14, 19
            # orange frame
            m = size // 16
            if x < m or x >= size - m or y < m or y >= size - m:
                r, g, b = 245, 158, 11
            # prison bars
            bar_w = max(4, size // 28)
            gap = size // 6
            for i in range(1, 6):
                bx = i * gap
                if abs(x - bx) < bar_w // 2 and m * 2 < y < size - m * 2:
                    r, g, b = 156, 163, 175
            # horizontal cross bars
            for fy in (0.30, 0.70):
                if abs(y - int(size * fy)) < bar_w // 2 and m * 2 < x < size - m * 2:
                    r, g, b = 107, 114, 128
            row += bytes((r, g, b))
        rows.append(bytes(row))
    def chunk(tag, data):
        c = struct.pack(">I", len(data)) + tag + data
        return c + struct.pack(">I", zlib.crc32(tag + data) & 0xffffffff)
    ihdr = struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0)
    data = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(b"".join(rows))) + chunk(b"IEND", b"")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data)
    print("wrote", path, size)

root = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "www", "icons")
png(os.path.join(root, "icon-192.png"), 192)
png(os.path.join(root, "icon-512.png"), 512)
