"""
Multi-camera GPU pipeline benchmark (no RTSP, no backend: safe to run anytime).

Reproduces the per-frame GPU work of local_detector.py:
  * YOLO person detection + ByteTrack (model.track, classes=[0], persist=True) at --imgsz
  * SCRFD face detection at 640 on every 2nd frame (same SCRFDDetector class)
on a synthetic 1080p frame built from real visitor crops, uncapped (measures processing
capacity, not the camera's frame rate).

Modes
  --mode procs  : N independent processes, one per "camera" (what run_multi_camera.py does today)
  --mode shared : ONE process that owns the models and serves N cameras round-robin
                  (--batch: one batched YOLO forward for all N frames, ByteTrack kept per camera)

Examples
  python scripts/bench_gpu_pipeline.py --mode procs --cams 1 2 4
  python scripts/bench_gpu_pipeline.py --mode procs --cams 1 2 4 --half
  python scripts/bench_gpu_pipeline.py --mode shared --cams 2 4 --half --batch
"""

import argparse
import glob
import json
import multiprocessing as mp
import os
import statistics
import subprocess
import sys
import threading
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
os.chdir(ROOT)


def make_frame(seed: int, w: int = 1920, h: int = 1080):
    """1080p frame with 4-6 real person crops pasted at different scales (gives YOLO real work)."""
    import cv2
    import numpy as np

    rng = np.random.default_rng(seed)
    frame = np.full((h, w, 3), 90, np.uint8)
    frame[:] = rng.integers(60, 140, size=(1, 1, 3), dtype=np.uint8)
    frame = cv2.GaussianBlur(frame + rng.integers(0, 25, size=frame.shape, dtype=np.uint8), (0, 0), 3)
    crops = sorted(glob.glob(os.path.join(ROOT, "static", "uploads", "visitors", "VIS-*.jpg")))
    for i in range(int(rng.integers(4, 7))):
        if not crops:
            break
        img = cv2.imread(crops[int(rng.integers(0, len(crops)))])
        if img is None:
            continue
        th = int(rng.integers(260, 620))
        tw = max(40, int(img.shape[1] * th / img.shape[0]))
        img = cv2.resize(img, (tw, th))
        x = int(rng.integers(0, w - tw))
        y = int(rng.integers(h // 4, h - th)) if h - th > h // 4 else 0
        frame[y:y + th, x:x + tw] = img
    return frame


def load_models(model_path: str, face_model: str, imgsz: int, half: bool):
    import torch
    from ultralytics import YOLO
    from local_detector import SCRFDDetector

    torch.backends.cudnn.benchmark = True
    model = YOLO(model_path, task="detect")
    if model_path.lower().endswith(".pt"):
        model.to("cuda:0")  # exported formats (.engine, .onnx) raise on .to()
    face = SCRFDDetector(model_path=face_model, conf_thresh=0.36)
    return model, face


def percentiles(xs):
    if not xs:
        return {"avg": 0.0, "p50": 0.0, "p95": 0.0}
    s = sorted(xs)
    return {
        "avg": round(1000 * statistics.fmean(s), 1),
        "p50": round(1000 * s[len(s) // 2], 1),
        "p95": round(1000 * s[min(len(s) - 1, int(0.95 * len(s)))], 1),
    }


# ----------------------------------------------------------------------------- procs mode
def proc_worker(idx, args, start_evt, out_q):
    import torch

    model, face = load_models(args.model, args.face_model, args.imgsz, args.half)
    tracker_cfg = os.path.join(ROOT, "bytetrack.yaml")
    frames = [make_frame(idx * 10 + k) for k in range(4)]
    # warm-up (cudnn autotune, tracker init)
    for k in range(10):
        with torch.inference_mode():
            model.track(source=frames[k % 4], classes=[0], conf=0.31, imgsz=args.imgsz, persist=True,
                        tracker=tracker_cfg, verbose=False, quantize=(16 if args.half else None))
        face.detect(frames[k % 4], input_size=(640, 640))
    out_q.put(("ready", idx))
    start_evt.wait()
    t_yolo, t_face, t_frame = [], [], []
    n = 0
    t_end = time.perf_counter() + args.seconds
    while time.perf_counter() < t_end:
        f0 = time.perf_counter()
        fr = frames[n % 4].copy()  # local_detector copies every frame (clean_frame)
        with torch.inference_mode():
            r = model.track(source=fr, classes=[0], conf=0.31, imgsz=args.imgsz, persist=True,
                            tracker=tracker_cfg, verbose=False, quantize=(16 if args.half else None))
        _ = r[0].boxes.xyxy.tolist() if r and r[0].boxes is not None else []
        f1 = time.perf_counter()
        t_yolo.append(f1 - f0)
        if n % 2 == 0:
            face.detect(fr, input_size=(640, 640))
            t_face.append(time.perf_counter() - f1)
        t_frame.append(time.perf_counter() - f0)
        n += 1
    out_q.put(("done", idx, {
        "frames": n,
        "fps": round(n / args.seconds, 2),
        "yolo_ms": percentiles(t_yolo),
        "face_ms": percentiles(t_face),
        "frame_ms": percentiles(t_frame),
        "vram_mb": round(torch.cuda.max_memory_reserved() / 2**20),
    }))


# ----------------------------------------------------------------------------- shared mode
def run_shared(n_cams, args):
    import numpy as np
    import torch
    from ultralytics.trackers.byte_tracker import BYTETracker
    from ultralytics.utils import IterableSimpleNamespace, YAML

    model, face = load_models(args.model, args.face_model, args.imgsz, args.half)
    tcfg = IterableSimpleNamespace(**YAML.load(os.path.join(ROOT, "bytetrack.yaml")))
    trackers = [BYTETracker(args=tcfg) for _ in range(n_cams)]  # one per camera
    frames = [[make_frame(c * 10 + k) for k in range(4)] for c in range(n_cams)]

    def step(n):
        batch = [frames[c][n % 4].copy() for c in range(n_cams)]
        with torch.inference_mode():
            if args.batch:
                res = model.predict(source=batch, classes=[0], conf=0.31, imgsz=args.imgsz,
                                    verbose=False, quantize=(16 if args.half else None))
            else:
                res = [model.predict(source=b, classes=[0], conf=0.31, imgsz=args.imgsz,
                                     verbose=False, quantize=(16 if args.half else None))[0] for b in batch]
        for c, r in enumerate(res):
            det = r.boxes.cpu().numpy()
            trackers[c].update(det, batch[c])
        return batch

    for k in range(10):
        b = step(k)
        face.detect(b[0], input_size=(640, 640))
    t_frame, t_face = [], []
    n = 0
    t_end = time.perf_counter() + args.seconds
    while time.perf_counter() < t_end:
        f0 = time.perf_counter()
        batch = step(n)
        f1 = time.perf_counter()
        if n % 2 == 0:
            for b in batch:
                face.detect(b, input_size=(640, 640))
            t_face.append(time.perf_counter() - f1)
        t_frame.append(time.perf_counter() - f0)
        n += 1
    per_cam = n / args.seconds
    return {
        "cams": n_cams,
        "per_cam_fps": round(per_cam, 2),
        "aggregate_fps": round(per_cam * n_cams, 2),
        "round_ms": percentiles(t_frame),
        "face_round_ms": percentiles(t_face),
        "vram_mb": round(torch.cuda.max_memory_reserved() / 2**20),
    }


# ----------------------------------------------------------------------------- monitors
class GpuSampler:
    def __init__(self):
        self.util, self.mem = [], []
        self.cpu = []
        self._stop = threading.Event()

    def start(self):
        self.proc = subprocess.Popen(
            ["nvidia-smi", "--query-gpu=utilization.gpu,memory.used", "--format=csv,noheader,nounits", "-lms", "500"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        threading.Thread(target=self._read, daemon=True).start()
        try:
            import psutil
            psutil.cpu_percent(None)

            def cpu_loop():
                while not self._stop.wait(0.5):
                    self.cpu.append(psutil.cpu_percent(None))
            threading.Thread(target=cpu_loop, daemon=True).start()
        except ImportError:
            pass

    def _read(self):
        for line in self.proc.stdout:
            try:
                u, m = [float(x) for x in line.strip().split(",")]
                self.util.append(u)
                self.mem.append(m)
            except ValueError:
                pass

    def stop(self):
        self._stop.set()
        self.proc.terminate()
        return {
            "gpu_util_avg": round(statistics.fmean(self.util), 1) if self.util else None,
            "gpu_mem_peak_mb": max(self.mem) if self.mem else None,
            "cpu_avg": round(statistics.fmean(self.cpu), 1) if self.cpu else None,
        }


def bench_procs(n, args):
    ctx = mp.get_context("spawn")
    start_evt = ctx.Event()
    q = ctx.Queue()
    ps = [ctx.Process(target=proc_worker, args=(i, args, start_evt, q)) for i in range(n)]
    for p in ps:
        p.start()
    ready = 0
    while ready < n:
        if q.get()[0] == "ready":
            ready += 1
    mon = GpuSampler()
    mon.start()
    start_evt.set()
    results = {}
    while len(results) < n:
        msg = q.get()
        if msg[0] == "done":
            results[msg[1]] = msg[2]
    sysm = mon.stop()
    for p in ps:
        p.join()
    per = [results[i] for i in range(n)]
    return {
        "cams": n,
        "per_cam_fps": [r["fps"] for r in per],
        "aggregate_fps": round(sum(r["fps"] for r in per), 2),
        "yolo_ms": [r["yolo_ms"] for r in per],
        "face_ms": [r["face_ms"] for r in per],
        "vram_mb_per_proc": [r["vram_mb"] for r in per],
        **sysm,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", choices=["procs", "shared"], default="procs")
    ap.add_argument("--cams", type=int, nargs="+", default=[1, 2, 4])
    ap.add_argument("--seconds", type=float, default=20.0)
    ap.add_argument("--model", default="models/yolo26s.pt")
    ap.add_argument("--face-model", default="models/scrfd_2.5g_bnkps.pt")
    ap.add_argument("--imgsz", type=int, default=1024)
    ap.add_argument("--half", action="store_true")
    ap.add_argument("--batch", action="store_true", help="shared mode: one batched forward for all cameras")
    ap.add_argument("--tag", default="")
    ap.add_argument("--out", default=os.path.join(ROOT, "logs", "bench_gpu_pipeline.jsonl"))
    args = ap.parse_args()

    for n in args.cams:
        if args.mode == "procs":
            res = bench_procs(n, args)
        else:
            mon = GpuSampler()
            mon.start()
            res = run_shared(n, args)
            res.update(mon.stop())
        res.update({"mode": args.mode, "imgsz": args.imgsz, "half": args.half, "batch": args.batch,
                    "model": os.path.basename(args.model), "tag": args.tag})
        print(json.dumps(res))
        os.makedirs(os.path.dirname(args.out), exist_ok=True)
        with open(args.out, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(res) + "\n")


if __name__ == "__main__":
    main()
