"""Would moving per-track recognition to a background thread (change "B") raise the detector's fps?

It only helps if that work overlaps with person detection. Work that mostly waits on the GPU cannot
overlap: the GPU runs one job at a time. This measures, on real visitor snapshots:

  1. each per-track piece alone: wall time vs CPU time of the calling thread
     (ArcFace face embedding, clothing tagging = pose model + colour histograms, OSNet body embedding)
  2. detection (YOLO track model) alone
  3. detection + per-track work run one after another vs in two threads at once

Run it with NO detector running (they share the GPU):
    .venv\\Scripts\\python.exe scripts\\bench_per_track_overlap.py
"""
import argparse
import glob
import json
import os
import sys
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import cv2  # noqa: E402
import numpy as np  # noqa: E402


def timed(fn, n):
    walls, cpus = [], []
    for _ in range(n):
        w0, c0 = time.perf_counter(), time.thread_time()
        fn()
        walls.append(time.perf_counter() - w0)
        cpus.append(time.thread_time() - c0)
    return 1000 * float(np.mean(walls)), 1000 * float(np.mean(cpus))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="models/yolo26s.pt")
    ap.add_argument("--imgsz", type=int, default=1024)
    ap.add_argument("--n", type=int, default=150)
    ap.add_argument("--cpu-threads", type=int, default=2, help="match the detector's --cpu-threads")
    args = ap.parse_args()

    if args.cpu_threads > 0:
        import torch
        torch.set_num_threads(args.cpu_threads)
        cv2.setNumThreads(args.cpu_threads)

    snaps = sorted(glob.glob("static/uploads/visitors/VIS-*.jpg"))[-40:]
    crops = [c for c in (cv2.imread(p) for p in snaps) if c is not None]
    if not crops:
        sys.exit("No visitor snapshots found in static/uploads/visitors/")
    frame = cv2.resize(crops[0], (1280, 720))
    print(f"[*] {len(crops)} snapshots, frame 1280x720, n={args.n}")

    from ultralytics import YOLO
    from app.vision.face_embedder import FaceEmbedder
    from app.vision.body_embedder import BodyEmbedder
    from app.vision import clothing_color as cc

    model = YOLO(args.model)
    face = FaceEmbedder()
    body = BodyEmbedder()

    def detect():
        model.track(source=frame, classes=[0], imgsz=args.imgsz, persist=True, verbose=False)

    i = {"k": 0}

    def crop():
        i["k"] = (i["k"] + 1) % len(crops)
        return crops[i["k"]]

    def face_emb():
        c = crop()
        h, w = c.shape[:2]
        face.extract_embedding(c[: h // 3, w // 4: 3 * w // 4])

    def clothing():
        cc._CACHE.clear()  # describe() caches per photo; the live detector sees new crops every frame
        cc.describe(crop())

    def body_emb():
        body.extract_embedding(crop())

    def per_track():  # one person: what a busy frame does for each tracked person
        face_emb(); clothing(); body_emb()

    for fn in (detect, face_emb, clothing, body_emb):  # warm-up (CUDA init, cuDNN autotune)
        for _ in range(10):
            fn()

    res = {}
    for name, fn in (("detect", detect), ("face_embedding", face_emb), ("clothing_tag", clothing),
                     ("body_embedding", body_emb), ("per_track_total", per_track)):
        wall, cpu = timed(fn, args.n)
        res[name] = {"wall_ms": round(wall, 2), "cpu_ms": round(cpu, 2)}
        print(f"  {name:16s} wall {wall:6.2f} ms   calling-thread CPU {cpu:6.2f} ms")

    t0 = time.perf_counter()
    for _ in range(args.n):
        detect(); per_track()
    seq = time.perf_counter() - t0

    def loop(fn):
        for _ in range(args.n):
            fn()

    a = threading.Thread(target=loop, args=(detect,))
    b = threading.Thread(target=loop, args=(per_track,))
    t0 = time.perf_counter()
    a.start(); b.start(); a.join(); b.join()
    par = time.perf_counter() - t0

    seq_ms, par_ms = 1000 * seq / args.n, 1000 * par / args.n
    saved = seq_ms - par_ms
    share = saved / max(1e-9, res["per_track_total"]["wall_ms"])
    print(f"\n  detect + per_track, one after another : {seq_ms:6.2f} ms/frame")
    print(f"  detect || per_track, two threads      : {par_ms:6.2f} ms/frame")
    print(f"  saved by overlapping                  : {saved:6.2f} ms/frame "
          f"({100 * share:.0f}% of per-track time)")
    res.update({"sequential_ms": round(seq_ms, 2), "parallel_ms": round(par_ms, 2),
                "saved_ms": round(saved, 2), "saved_share": round(share, 3)})
    os.makedirs("logs", exist_ok=True)
    with open("logs/bench_per_track_overlap.jsonl", "a", encoding="utf-8") as f:
        f.write(json.dumps({"ts": time.strftime("%Y-%m-%d %H:%M:%S"), "model": args.model,
                            "imgsz": args.imgsz, "n": args.n, **res}) + "\n")


if __name__ == "__main__":
    main()
