# -*- coding: utf-8 -*-
"""绿幕抠像：把纯绿背景的视频转成带 alpha 通道的 VP9 webm（供 build_assets.py 使用）。

用法：
  python tools/chroma_key.py <in.mp4> <out.webm> [--lo 0.10] [--hi 0.92] [--crf 26] [--scale 1.0]

原理：按“前景与键色的线性混合”反解。键色 G 每帧从画面边框估计（自动适应轻微的明暗漂移），
某像素的“绿色度” green = G - max(R, B)，alpha = 1 - green / green(G)。green 高于 hi 倍视为全透明、
低于 lo 倍视为全不透明，中间线性过渡；然后做一次反混合 (C - (1-a)·G) / a 还原前景色，并对
绿色超过 max(R, B) 的像素去溢色（本角色没有绿色，这样做是安全的）。

--scale 小于 1 时在预乘 alpha 空间里等比缩小输出，可明显加快编码；最终面板尺寸只有源片的
七成左右，中间片不需要保留全分辨率。
"""
import argparse
import subprocess
import sys
from pathlib import Path

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
from build_assets import FFMPEG, encode, even, log, probe  # noqa: E402


def decode_rgb(path, w, h):
    size = w * h * 3
    if size <= 0:
        sys.exit(f"解码尺寸不合法：{path} ({w}x{h})")
    p = subprocess.Popen(
        [FFMPEG, "-hide_banner", "-v", "error", "-i", str(path), "-map", "0:v:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        stdout=subprocess.PIPE,
    )
    while True:
        buf = p.stdout.read(size)
        if len(buf) < size:
            break
        yield np.frombuffer(buf, dtype=np.uint8).reshape(h, w, 3)
    p.wait()


def key_frame(rgb, lo, hi, border):
    f = rgb.astype(np.float32)
    h, w = f.shape[:2]
    edge = np.concatenate([f[:border].reshape(-1, 3), f[-border:].reshape(-1, 3), f[:, :border].reshape(-1, 3), f[:, -border:].reshape(-1, 3)])
    key = edge.mean(axis=0)
    green = f[..., 1] - np.maximum(f[..., 0], f[..., 2])
    key_green = max(1.0, float(key[1] - max(key[0], key[2])))
    alpha = np.clip((hi - green / key_green) / (hi - lo), 0.0, 1.0)

    a = alpha[..., None]
    fg = (f - (1.0 - a) * key) / np.maximum(a, 1e-3)  # 反混合
    spill = fg[..., 1] > np.maximum(fg[..., 0], fg[..., 2])
    fg[..., 1] = np.where(spill, np.maximum(fg[..., 0], fg[..., 2]), fg[..., 1])  # 去溢色
    fg = np.clip(fg, 0, 255)
    # 全透明像素的 RGB 取整帧前景的平均色，避免 4:2:0 色度抽样把背景色“拖”到边缘上
    opaque = alpha > 0.98
    mean = fg[opaque].mean(axis=0) if opaque.any() else np.zeros(3, np.float32)
    fg[alpha <= 0.0] = mean
    out = np.empty((h, w, 4), np.uint8)
    out[..., :3] = fg.astype(np.uint8)
    out[..., 3] = (alpha * 255 + 0.5).astype(np.uint8)
    return out, key_green, float((alpha > 0).mean())


def shrink(rgba, w, h):
    im = Image.fromarray(rgba, "RGBA").convert("RGBa")
    return np.asarray(im.resize((w, h), Image.LANCZOS).convert("RGBA"))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("src")
    ap.add_argument("dst")
    ap.add_argument("--lo", type=float, default=0.10, help="绿色度低于键色的这个比例视为全不透明")
    ap.add_argument("--hi", type=float, default=0.92, help="绿色度高于键色的这个比例视为全透明")
    ap.add_argument("--crf", type=int, default=26)
    ap.add_argument("--border", type=int, default=12)
    ap.add_argument("--scale", type=float, default=1.0, help="输出缩放比例（<=1）")
    a = ap.parse_args()
    sw, sh, fps = probe(a.src)
    w, h = (even(sw * a.scale), even(sh * a.scale)) if a.scale < 1 else (sw, sh)
    stats = []

    def frames():
        for fr in decode_rgb(a.src, sw, sh):
            out, key_green, coverage = key_frame(fr, a.lo, a.hi, a.border)
            stats.append((key_green, coverage))
            yield out if (w, h) == (sw, sh) else shrink(out, w, h)

    encode(Path(a.dst), w, h, fps, frames(), a.crf)
    keys = [s[0] for s in stats]
    cov = [s[1] for s in stats]
    log(f"[抠像] {Path(a.src).name} {sw}x{sh} → {w}x{h} @ {fps:g}fps, {len(stats)} 帧, "
        f"键色绿色度 {min(keys):.0f}~{max(keys):.0f}, 前景占比 {min(cov):.3f}~{max(cov):.3f} → "
        f"{a.dst} ({Path(a.dst).stat().st_size / 1024:.0f} KB)")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    main()
