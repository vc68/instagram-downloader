# -*- coding: utf-8 -*-
"""把扩展打包成可分发 zip（根目录即 manifest.json）。"""
import os
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
NAME = os.path.basename(ROOT)
OUT = os.path.join(os.path.dirname(ROOT), NAME + ".zip")

INCLUDE_DIRS = ["src"]
INCLUDE_FILES = ["manifest.json", "README.md"]

count = 0
with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
    for f in INCLUDE_FILES:
        p = os.path.join(ROOT, f)
        if os.path.exists(p):
            z.write(p, f)
            count += 1
    for d in INCLUDE_DIRS:
        base = os.path.join(ROOT, d)
        for dirpath, _dirnames, filenames in os.walk(base):
            for fn in filenames:
                full = os.path.join(dirpath, fn)
                rel = os.path.relpath(full, ROOT).replace("\\", "/")
                z.write(full, rel)
                count += 1

print("打包完成: %s" % OUT)
print("文件数: %d, 大小: %.1f KB" % (count, os.path.getsize(OUT) / 1024.0))
