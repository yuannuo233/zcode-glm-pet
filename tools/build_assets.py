# -*- coding: utf-8 -*-
"""GLM 桌宠素材管线：把各段透明动画对齐到同一锚点、各自裁成紧凑画布、压成面板用的 VP9-alpha webm。

用法：
  python tools/build_assets.py                 # 按 tools/clips.json 构建，输出到 glm-pet/assets
  python tools/build_assets.py --crf 36        # CRF 越大体积越小、画质越低
  python tools/build_assets.py --only idle     # 只重建指定片段（派生/共享片段需与来源一起）

依赖见 tools/requirements.txt（imageio-ffmpeg 自带支持 libvpx 的 ffmpeg，无需单独安装 ffmpeg）。

位置稳定性（面板里角色不会左右跳）靠两件事：
  1. 统一锚点：每个片段取锚点（正面片段=首帧脚底中心；侧面/转身片段=胯部重心）映射到参考
     片段（idle）的坐标系，面板把所有片段的锚点摆到同一个屏幕位置；
  2. 头部锁定（stabilize=head）：生成视频里角色会整体漂移（比如边转身边挪了半个人身），
     逐帧测量“头部重心”（包围盒顶部 28% 的前景重心）并平移回首帧位置，再裁切编码。
     稳定化之后的片段，头始终钉在同一位置，转身/走路都像在原地进行。

clips.json 里每个片段可用的字段：
  source      源视频（带 alpha 的 webm）
  range       [起始帧, 结束帧]，含两端；省略表示整段
  step        帧步长（2 = 隔帧取，动作快一倍）
  loop        是否循环播放
  loopBlend   N：循环首尾做 N 帧交叉淡化。要求 range 恰好覆盖一个整周期（末帧 ≈ 首帧），
              输出帧数 = 原帧数 - N - 1，用来消掉生成视频首尾不一致造成的接缝跳动
  stabilize   "head"：逐帧做头部锁定（漂移补偿）
  anchorX     "hips"：锚点横坐标用胯部重心（角色高度 38%~62% 段的前景重心），纵向仍用脚底
  face        播完朝向："front" | "right" | "left"，面板据此决定要不要先转身、要不要镜像
  reverse     派生：把另一个片段倒放；speed 为抽帧倍率
"""
import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

import numpy as np
from PIL import Image

try:
    import imageio_ffmpeg
except ImportError:  # pragma: no cover
    sys.exit("需要 imageio-ffmpeg：pip install -r tools/requirements.txt")

FFMPEG = imageio_ffmpeg.get_ffmpeg_exe()
ROOT = Path(__file__).resolve().parent.parent


def log(msg):
    print(msg, flush=True)


# ---------- ffmpeg 基础 ----------
def probe(path):
    """返回 (宽, 高, 帧率)。尺寸前后必须是分隔符，否则会把 "avc1 / 0x31637661" 这种编码器标识误读成宽高。"""
    info = subprocess.run(
        [FFMPEG, "-hide_banner", "-i", str(path)], capture_output=True, text=True, encoding="utf-8", errors="replace"
    ).stderr
    m = re.search(r"Video: [^\n]*?[\s,](\d{2,5})x(\d{2,5})[\s,][^\n]*?([\d.]+) fps", info)
    if not m:
        sys.exit(f"无法解析视频信息：{path}")
    w, h, fps = int(m.group(1)), int(m.group(2)), float(m.group(3))
    if w < 2 or h < 2 or fps <= 0:
        sys.exit(f"视频尺寸或帧率不合法：{path} ({w}x{h} @ {fps})")
    return w, h, fps


def decode(path, w, h, count=None):
    """逐帧解码为 RGBA。必须用 libvpx-vp9 解码器，ffmpeg 默认的 vp9 解码器会丢掉 alpha 通道。

    count 给出最多解码多少帧（让 ffmpeg 自己正常收尾，避免管道被提前掐断报错）。
    """
    size = w * h * 4
    if size <= 0:
        sys.exit(f"解码尺寸不合法：{path} ({w}x{h})")
    cmd = [FFMPEG, "-hide_banner", "-v", "error", "-c:v", "libvpx-vp9", "-i", str(path), "-map", "0:v:0"]
    if count is not None:
        cmd += ["-frames:v", str(count)]
    p = subprocess.Popen(cmd + ["-f", "rawvideo", "-pix_fmt", "rgba", "-"], stdout=subprocess.PIPE)
    try:
        while True:
            buf = p.stdout.read(size)
            if len(buf) < size:
                break
            yield np.frombuffer(buf, dtype=np.uint8).reshape(h, w, 4)
    finally:
        if p.poll() is None:  # 调用方提前不读了：把解码器收掉，别让它对着断掉的管道报错
            p.kill()
    p.wait()


def frames_of(path, w, h, start=0, end=None, step=1):
    """按 [start, end]（含两端，帧号）与步长取帧。"""
    for i, fr in enumerate(decode(path, w, h, None if end is None else end + 1)):
        if i < start:
            continue
        if (i - start) % step == 0:
            yield fr


def encode(path, w, h, fps, frames, crf):
    expected = w * h * 4
    if expected <= 0:
        sys.exit(f"编码尺寸不合法：{path} ({w}x{h})")
    p = subprocess.Popen(
        [FFMPEG, "-hide_banner", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", f"{w}x{h}",
         "-r", f"{fps:g}", "-i", "-", "-an", "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-b:v", "0",
         "-crf", str(crf), "-auto-alt-ref", "0", "-row-mt", "1", "-deadline", "good", "-cpu-used", "2", str(path)],
        stdin=subprocess.PIPE,
    )
    try:
        for f in frames:
            data = f.tobytes()
            if len(data) != expected:
                sys.exit(f"帧大小与画布不符：期望 {expected} 字节，实际 {len(data)}")
            p.stdin.write(data)
        p.stdin.close()
    except BrokenPipeError:
        sys.exit(f"编码器提前退出：{path}")
    if p.wait() != 0:
        sys.exit(f"编码失败：{path}")


def has_alpha(path):
    head = open(path, "rb").read(65536)
    return head.find(bytes([0x53, 0xC0, 0x81])) >= 0  # Matroska TrackVideo.AlphaMode = 1


# ---------- 几何 ----------
def alpha_box(alpha, thr=128):
    ys, xs = np.where(alpha >= thr)
    if len(ys) == 0:
        return None
    return float(xs.min()), float(ys.min()), float(xs.max()) + 1.0, float(ys.max()) + 1.0


def head_centroid(frame):
    """头部重心：包围盒顶部 28% 的前景重心 x（头发占比大，正面/侧面/背面都稳）。"""
    alpha = frame[..., 3]
    box = alpha_box(alpha)
    if box is None:
        return None
    x0, y0, x1, y1 = box
    band = alpha[int(y0): int(y0 + (y1 - y0) * 0.28)] >= 128
    if not band.any():
        return None
    return float(np.where(band)[1].mean())


def hips_point(frame):
    """胯部重心与脚底：角色高度 38%~62% 这一段的前景重心 x，加上包围盒底边 y。"""
    alpha = frame[..., 3]
    box = alpha_box(alpha)
    if box is None:
        return None
    x0, y0, x1, y1 = box
    h = y1 - y0
    lo, hi = int(y1 - h * 0.62), max(int(y1 - h * 0.38), int(y1 - h * 0.62) + 1)
    band = alpha[lo:hi] >= 128
    x = float(np.where(band)[1].mean()) if band.any() else (x0 + x1) / 2
    return x, y1


def anchor_of(alpha):
    """首帧锚点：脚底中心（最下面一行不透明像素的重心）与角色高度（包围盒高）。"""
    box = alpha_box(alpha)
    if box is None:
        sys.exit("首帧完全透明，无法计算锚点")
    x0, y0, x1, y1 = box
    h = y1 - y0
    band = alpha[int(y1 - max(2, h * 0.04)): int(y1)] >= 128
    return {"x": float(np.where(band)[1].mean()), "y": y1, "h": h}


def to_world(box, src, ref):
    """源片段包围盒 -> 参考片段坐标系。"""
    k = ref["h"] / src["h"]
    x0, y0, x1, y1 = box
    return (ref["x"] + (x0 - src["x"]) * k, ref["y"] + (y0 - src["y"]) * k,
            ref["x"] + (x1 - src["x"]) * k, ref["y"] + (y1 - src["y"]) * k)


def union(boxes):
    return (min(b[0] for b in boxes), min(b[1] for b in boxes), max(b[2] for b in boxes), max(b[3] for b in boxes))


def even(v):
    return max(2, int(round(v / 2.0)) * 2)


def ints(box):
    return None if box is None else [int(round(v)) for v in box]


# ---------- 稳定化 ----------
def smooth(series, win):
    """简单的居中滑动平均，去掉重心测量的逐帧抖动。"""
    n = len(series)
    out = []
    for i in range(n):
        lo, hi = max(0, i - win), min(n, i + win + 1)
        out.append(sum(series[lo:hi]) / (hi - lo))
    return out


def stabilize_head(frames, win=7):
    """头部锁定：把每帧的头部重心平移回首帧位置，返回稳定化后的帧列表。

    生成的视频里角色经常边做动作边整体漂移（转身段漂了约 200px），不锁住的话镜头里
    人会“滑来滑去”。锁头之后头不动，身体的摆动都还在。
    """
    frames = list(frames)
    ref = head_centroid(frames[0])
    if ref is None:
        sys.exit("首帧为空，无法做头部锁定")
    raw = []
    for f in frames:
        c = head_centroid(f)
        raw.append(ref if c is None else c)
    # 空帧沿用上一帧的测量
    for i in range(1, len(raw)):
        if raw[i] is None:
            raw[i] = raw[i - 1]
    shifts = smooth([ref - x for x in raw], win)
    out = []
    for f, dx in zip(frames, shifts):
        if abs(dx) < 0.2:
            out.append(f)
            continue
        dx = int(round(dx))
        g = np.zeros_like(f)
        w = f.shape[1]
        if dx >= 0:
            if dx < w:
                g[:, dx:] = f[:, : w - dx]
        else:
            if -dx < w:
                g[:, : w + dx] = f[:, -dx:]
        out.append(g)
    return out, float(max(abs(s) for s in shifts))


# ---------- 重采样与混合 ----------
def resample(frame, out_w, out_h, geo):
    """一次双三次重采样直接从源帧到输出画布；在预乘 alpha 空间里做，避免半透明边缘发黑。"""
    # 输出像素 (u,v) -> 世界坐标 (box0 + u/sx, box1 + v/sy) -> 源坐标 (ax + (wx - rx)/k, ay + (wy - ry)/k)
    a = 1.0 / (geo["k"] * geo["sx"])
    e = 1.0 / (geo["k"] * geo["sy"])
    c = geo["ax"] + (geo["box"][0] - geo["rx"]) / geo["k"]
    f = geo["ay"] + (geo["box"][1] - geo["ry"]) / geo["k"]
    im = Image.fromarray(frame, "RGBA").convert("RGBa")
    out = im.transform((out_w, out_h), Image.AFFINE, (a, 0, c, 0, e, f), resample=Image.BICUBIC)
    return np.asarray(out.convert("RGBA"))


def blend_frames(a, b, t):
    """在预乘 alpha 空间里按 t 插值两帧。"""
    pa = a.astype(np.float32)
    pb = b.astype(np.float32)
    aa = pa[..., 3:4] / 255.0
    ab = pb[..., 3:4] / 255.0
    pa[..., :3] *= aa
    pb[..., :3] *= ab
    out = pa * (1.0 - t) + pb * t
    alpha = out[..., 3:4]
    rgb = np.where(alpha >= 2.0, out[..., :3] * 255.0 / np.maximum(alpha, 1.0), out[..., :3])
    out[..., :3] = np.clip(rgb, 0, 255)
    return out.astype(np.uint8)


def blend_loop(frames, k):
    """循环片段的首尾衔接：输入 frames[0..n-1] 且末帧 ≈ 首帧（恰好一个整周期）。

    把末尾 k 帧（不含那个重复的末帧）淡入到开头 k 帧，并丢掉开头那 k 帧
    （内容已被过渡帧覆盖），得到帧数减少 k+1 的无缝循环。
    """
    n = len(frames)
    if k <= 0 or n <= 2 * k + 1:
        return list(frames)
    out = [blend_frames(frames[n - 1 - k + i], frames[i], (i + 1) / (k + 1)) for i in range(k)]
    out.extend(frames[k : n - 1 - k])
    return out


def canvas_for(world_box, scale, margin_ratio=0.04):
    """世界坐标包围盒 -> 紧凑画布（尺寸、缩放、锚点在画布中的位置）。"""
    m = (world_box[3] - world_box[1]) * margin_ratio
    box = (world_box[0] - m, world_box[1] - m, world_box[2] + m, world_box[3] + m)
    w, h = even((box[2] - box[0]) * scale), even((box[3] - box[1]) * scale)
    return {"box": box, "w": w, "h": h, "sx": w / (box[2] - box[0]), "sy": h / (box[3] - box[1])}


def anchor_in(canvas, ref):
    ax = (ref["x"] - canvas["box"][0]) * canvas["sx"]
    ay = (ref["y"] - canvas["box"][1]) * canvas["sy"]
    return [round(ax, 1), round(ay, 1)]


def frame_sel(c):
    rng = c.get("range")
    start, end = (int(rng[0]), int(rng[1])) if rng else (0, None)
    step = max(1, int(c.get("step", 1)))
    return start, end, step


# ---------- 主流程 ----------
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", default=str(ROOT / "tools" / "clips.json"))
    ap.add_argument("--out", default=str(ROOT / "glm-pet" / "assets"))
    ap.add_argument("--crf", type=int, default=34)
    ap.add_argument("--only", nargs="*", help="只重建这些片段 id")
    args = ap.parse_args()
    cfg = json.load(open(args.config, encoding="utf-8"))
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    only = set(args.only or [])
    manifest_path = out_dir / "manifest.json"
    # --only 是增量重建：沿用上次清单里的比例和没被重建的片段，保证所有片段在同一坐标系里
    previous = {}
    if only and manifest_path.exists():
        try:
            previous = json.loads(manifest_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            previous = {}
    if not isinstance(previous, dict):
        previous = {}

    sources = [c for c in cfg["clips"] if "source" in c and (not only or c["id"] in only)]
    derived = [c for c in cfg["clips"] if "reverse" in c and (not only or c["id"] in only)]
    for d in derived:
        if d["reverse"] not in {s["id"] for s in sources} and d["reverse"] not in previous.get("clips", {}):
            sys.exit(f"派生片段 {d['id']} 依赖 {d['reverse']}，--only 时需要一起构建")
    if not sources and not derived:
        sys.exit("没有可构建的片段")

    # 1) 分析每个片段：尺寸、帧率、锚点、（稳定化后的）全程包围盒
    info = {}
    for c in sources:
        path = Path(c["source"])
        if not path.is_absolute():
            path = ROOT / path
        if not path.exists():
            sys.exit(f"找不到素材：{path}")
        if not has_alpha(path):
            sys.exit(f"素材没有 alpha 通道（WebM 头里没有 AlphaMode=1）：{path}")
        w, h, fps = probe(path)
        start, end, step = frame_sel(c)
        frames = list(frames_of(path, w, h, start, end, step))
        if not frames:
            sys.exit(f"片段 {c['id']} 的取帧范围为空：{c.get('range')}")
        drift = 0.0
        if c.get("stabilize") == "head":
            frames, drift = stabilize_head(frames)
        first = frames[0]
        if c.get("anchorX") == "hips":
            hp = hips_point(first)
            if hp is None:
                sys.exit(f"片段 {c['id']} 首帧为空，无法计算胯部锚点")
            box0 = alpha_box(first[..., 3])
            anchor = {"x": hp[0], "y": hp[1], "h": box0[3] - box0[1]}
        else:
            anchor = anchor_of(first[..., 3])
        box_all = None
        for fr in frames:
            b = alpha_box(fr[..., 3])
            if b is not None:
                box_all = union([box_all, b]) if box_all else b
        info[c["id"]] = {"path": path, "w": w, "h": h, "fps": fps, "frames": frames, "anchor": anchor, "box": box_all}
        log(f"[分析] {c['id']}: {w}x{h} @ {fps:g}fps, {len(frames)} 帧, 锚点 x={anchor['x']:.1f} y={anchor['y']:.0f} 高={anchor['h']:.0f}"
            + (f"，头部锁定最大补偿 {drift:.0f}px" if drift else ""))

    ref_id = cfg.get("reference", "idle")
    if ref_id not in info:
        sys.exit(f"参考片段 {ref_id} 不在本次构建范围内")
    ref = info[ref_id]["anchor"]
    fps = info[ref_id]["fps"]
    char_height = previous.get("charHeight") or cfg.get("charHeight", 440)
    scale = char_height / ref["h"]  # 输出像素 / 参考片段源像素

    def decorate(entry, c):
        for key in ("title", "face"):
            if c.get(key) is not None:
                entry[key] = c[key]
        return entry

    # 2) 逐片段编码（各自紧凑画布），顺手记下首帧/末帧内容包围盒
    clips = {}
    for c in sources:
        cid = c["id"]
        d = info[cid]
        canvas = canvas_for(to_world(d["box"], d["anchor"], ref), scale)
        geo = {"k": ref["h"] / d["anchor"]["h"], "sx": canvas["sx"], "sy": canvas["sy"], "box": canvas["box"],
               "ax": d["anchor"]["x"], "ay": d["anchor"]["y"], "rx": ref["x"], "ry": ref["y"]}
        resampled = [resample(frame, canvas["w"], canvas["h"], geo) for frame in d["frames"]]
        if int(c.get("loopBlend", 0)) > 0:
            resampled = blend_loop(resampled, int(c["loopBlend"]))
        hips_mode = c.get("anchorX") == "hips"
        out = out_dir / f"{cid}.webm"
        seen = {"first": None, "last": None}
        hips = {"x": [], "y": []}

        def tracked():
            for f in resampled:
                box = alpha_box(f[..., 3])
                if box is not None:
                    if seen["first"] is None:
                        seen["first"] = box
                    seen["last"] = box
                if hips_mode:
                    hp = hips_point(f)
                    if hp:
                        hips["x"].append(hp[0])
                        hips["y"].append(hp[1])
                yield f

        encode(out, canvas["w"], canvas["h"], fps, tracked(), args.crf)
        # 锚点取整个片段的平均值：稳定化之后逐帧变化只有几个像素，平均更稳。
        # hips 是在重采样后的帧上测的，本身就是画布坐标，直接取均值即可
        if hips_mode and hips["x"]:
            anchor = [round(float(np.mean(hips["x"])), 1), round(float(np.mean(hips["y"])), 1)]
        else:
            anchor = anchor_in(canvas, ref)
        clips[cid] = decorate({
            "file": out.name, "width": canvas["w"], "height": canvas["h"], "fps": fps, "frames": len(resampled),
            "loop": bool(c.get("loop", False)), "anchor": anchor, "bytes": out.stat().st_size,
            "firstBox": ints(seen["first"]), "lastBox": ints(seen["last"]),
        }, c)
        log(f"[编码] {cid}: {out.name} {canvas['w']}x{canvas['h']} {len(resampled)} 帧 {out.stat().st_size / 1024:.0f} KB"
            + (f" 胯部锚点 {anchor}" if hips_mode else ""))

    # 3) 派生片段（倒放 + 抽帧加速），用于“睡醒起床”“转回正面”
    for c in derived:
        src = clips.get(c["reverse"]) or previous.get("clips", {}).get(c["reverse"])
        if not src:
            sys.exit(f"派生片段 {c['id']} 的来源 {c['reverse']} 不存在")
        step = max(1, int(round(c.get("speed", 2.0))))
        kept = [(f, alpha_box(f[..., 3])) for i, f in enumerate(decode(out_dir / src["file"], src["width"], src["height"])) if i % step == 0]
        kept.reverse()
        out = out_dir / f"{c['id']}.webm"
        encode(out, src["width"], src["height"], fps, (f for f, _ in kept), args.crf)
        entry = {k: v for k, v in src.items() if k not in ("file", "frames", "loop", "bytes", "title", "face", "firstBox", "lastBox")}
        clips[c["id"]] = decorate({**entry, "file": out.name, "frames": len(kept), "loop": False, "bytes": out.stat().st_size,
                                   "firstBox": ints(kept[0][1]), "lastBox": ints(kept[-1][1])}, c)
        log(f"[编码] {c['id']}: {src['file']} 倒放 ×{step} → {out.name} {len(kept)} 帧 {out.stat().st_size / 1024:.0f} KB")

    # 4) 海报帧（视频加载前的静态图 / 保持姿势），只重建本次构建过的片段对应的海报
    posters = {}
    for name, spec in cfg.get("posters", {}).items():
        clip_id, which = spec.split("#")
        if clip_id not in clips:
            continue
        clip = clips[clip_id]
        frames = list(decode(out_dir / clip["file"], clip["width"], clip["height"]))
        fr = frames[0] if which == "first" else frames[-1]
        out = out_dir / f"{name}.webp"
        Image.fromarray(fr, "RGBA").save(out, "WEBP", quality=90, method=6)
        posters[name] = {"file": out.name, "clip": clip_id}
        log(f"[海报] {name}: {out.name} {out.stat().st_size / 1024:.0f} KB")

    # 5) 清单。charHeight = 参考角色在输出里的像素高度，面板用它换算显示比例。
    merged_clips = {**previous.get("clips", {}), **clips}
    order = [c["id"] for c in cfg["clips"] if c["id"] in merged_clips]
    manifest = {
        "version": 2,
        "fps": fps,
        "charHeight": round(char_height, 1),
        "clips": {cid: merged_clips[cid] for cid in order},
        "posters": {**previous.get("posters", {}), **posters},
    }
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    total = sum(c["bytes"] for c in manifest["clips"].values()) / 1024 / 1024
    log(f"[完成] 本次 {len(clips)} 个片段；清单共 {len(manifest['clips'])} 个片段，{total:.2f} MB → {out_dir}")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    main()
