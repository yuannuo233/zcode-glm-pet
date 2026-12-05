# -*- coding: utf-8 -*-
"""向天翼开放平台的 Xing-Video2.1 提交一个“图生视频”任务，轮询并下载成片。

这是 GLM 桌宠素材管线里的“生成新动作”一步：给一张角色首帧（比如让角色站好、
抠好图的 PNG）和一段中文描述，模型会生成一段纯绿背景的视频，随后用 chroma_key.py
抠成透明 webm。

用法（密钥只从环境变量读取，不要写进任何文件或提交到仓库）：
  set XING_API_KEY=你的密钥
  python tools/generate_clip.py --image first.png --prompt prompt.txt --out out.mp4

接口要点（2026-01 实测）：
  - 提交：POST /v1/services/aigc/video-generation/video-synthesis，Bearer 鉴权；
    first_frame 的 url 用“裸 base64”（不要带 data: 前缀，带上会被判“图片格式不正确”）。
  - 轮询：GET /v1/tasks/{task_id}，直到 output.task_status == SUCCEEDED。
  - 下载：output.video_url 是相对签名路径，前面拼 https://api-maas.teleai.com.cn/aipaas-file/lm；
    这个签名链接不能再带 Authorization 头，带了会返回 400 InvalidArgument。
  - 时长 5~15 秒，分辨率 720P/480P，画幅跟随首帧图。
"""
import argparse
import base64
import json
import os
import sys
import time

import requests

BASE = "https://api-maas.teleai.com.cn"
SUBMIT = f"{BASE}/v1/services/aigc/video-generation/video-synthesis"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--image", required=True, help="首帧 PNG（建议先抠好图的透明底转绿底）")
    ap.add_argument("--prompt-file", required=True, help="中文提示词文本文件")
    ap.add_argument("--out", required=True, help="输出 mp4 路径")
    ap.add_argument("--duration", type=float, default=10.0, help="时长（秒，5~15）")
    ap.add_argument("--resolution", default="720P", choices=["480P", "720P"])
    ap.add_argument("--seed", type=int, default=42, help="固定种子便于复现；-1 表示随机")
    ap.add_argument("--poll", type=float, default=10.0, help="轮询间隔（秒）")
    ap.add_argument("--timeout", type=float, default=1500.0, help="总超时（秒）")
    ap.add_argument("--resubmit", default=None, help="跳过提交，直接轮询这个 task_id")
    a = ap.parse_args()
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    key = os.environ.get("XING_API_KEY")
    if not key:
        sys.exit("请先设置环境变量 XING_API_KEY（天翼开放平台密钥）。不要把密钥写进任何文件。")
    hdr = {"Authorization": f"Bearer {key}", "Content-Type": "application/json"}

    task_id = a.resubmit
    if not task_id:
        with open(a.image, "rb") as f:
            b64 = base64.b64encode(f.read()).decode()
        with open(a.prompt_file, encoding="utf-8") as f:
            prompt = f.read().strip()
        body = {
            "model": "Xing-Video2.1",
            "input": {
                "prompt": prompt,
                "media": [{"type": "first_frame", "url": b64}],  # 裸 base64，不要 data: 前缀
            },
            "parameters": {
                "resolution": a.resolution, "duration": a.duration, "seed": a.seed,
                "prompt_extend": False, "watermark": False,
            },
        }
        r = requests.post(SUBMIT, headers=hdr, json=body, timeout=120)
        print("submit ->", r.status_code, r.text[:600], flush=True)
        if r.status_code != 200:
            sys.exit(2)
        task_id = (r.json().get("output") or {}).get("task_id")
        if not task_id:
            sys.exit(3)
    print("task_id:", task_id, flush=True)

    t0 = time.time()
    last = None
    while time.time() - t0 < a.timeout:
        q = requests.get(f"{BASE}/v1/tasks/{task_id}", headers=hdr, timeout=60)
        try:
            d = q.json()
        except Exception:
            print("poll non-json:", q.status_code, q.text[:300], flush=True)
            time.sleep(a.poll)
            continue
        out = d.get("output") or {}
        st = out.get("task_status")
        if st != last:
            print(f"[{time.time() - t0:6.0f}s] status={st}", flush=True)
            last = st
        if st == "SUCCEEDED":
            path = out.get("video_url", "")
            url = path if path.startswith("http") else f"{BASE}/aipaas-file/lm{path}"
            # 签名链接不能再带 Authorization 头，带了会 400 InvalidArgument
            v = requests.get(url, timeout=300)
            print("download ->", v.status_code, len(v.content), "bytes", flush=True)
            if v.status_code != 200:
                print(v.text[:400], flush=True)
                sys.exit(4)
            with open(a.out, "wb") as f:
                f.write(v.content)
            print("saved:", a.out, flush=True)
            print("usage:", json.dumps(d.get("usage"), ensure_ascii=False), flush=True)
            return
        if st in ("FAILED", "UNKNOWN"):
            print("failed:", json.dumps(d, ensure_ascii=False)[:1500], flush=True)
            sys.exit(5)
        time.sleep(a.poll)
    print("timeout", flush=True)
    sys.exit(6)


if __name__ == "__main__":
    main()
