"""
Body Re-ID threshold calibration on real entry/exit snapshots.

Scores labelled snapshot pairs with the body Re-ID model and prints, per normalisation preset, the
score distributions of same-person and different-person pairs and a threshold sweep. Use it whenever
the Re-ID model, its preprocessing, or the camera changes: thresholds do not transfer between models.

Label sources (combine freely):
  * logs/exit_review_labels.jsonl  - staff "Confirm exit" / "Undo exit" verdicts (written automatically)
  * --pairs FILE.csv                - manual labels, columns: entry,exit,label  (label = same | different)
  * --auto-different                - entry photos of two different visitor IDs taken the same day,
                                      assumed to be different people (good stranger baseline, may contain
                                      a few unmerged re-entries)

Images are looked up in static/uploads/visitors/ and expire with FACE_RETENTION_DAYS, so run it while
the snapshots still exist.

  .venv\\Scripts\\python.exe scripts/calibrate_body_reid.py --pairs logs/body_reid_pairs.csv --auto-different
  .venv\\Scripts\\python.exe scripts/calibrate_body_reid.py --model osnet --pairs logs/body_reid_pairs.csv
"""
import argparse
import csv
import itertools
import json
import os
import re
import sys
from collections import defaultdict
from datetime import datetime

import cv2
import numpy as np

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

UPLOADS = os.path.join("static", "uploads", "visitors")
# Entry photo: VIS-2026-1041_1796189344.jpg (not _exit_ / _in_)
ENTRY_RE = re.compile(r"^(VIS-\d{4}-\d+)_(\d+)\.jpg$")


def load_pairs(args) -> list:
    pairs = []  # (entry_file, exit_file, is_same, source)
    if os.path.isfile(args.labels):
        with open(args.labels, encoding="utf-8") as f:
            for line in f:
                try:
                    e = json.loads(line)
                except ValueError:
                    continue
                if e.get("entry") and e.get("exit") and e.get("verdict") in ("same", "different"):
                    pairs.append((e["entry"], e["exit"], e["verdict"] == "same", "staff"))
    for path in args.pairs or []:
        with open(path, encoding="utf-8", newline="") as f:
            for row in csv.DictReader(f):
                label = (row.get("label") or "").strip().lower()
                if label in ("same", "different"):
                    pairs.append((row["entry"].strip(), row["exit"].strip(), label == "same", "manual"))
    if args.auto_different:
        by_day = defaultdict(list)
        for name in os.listdir(UPLOADS):
            m = ENTRY_RE.match(name)
            if m:
                by_day[datetime.fromtimestamp(int(m.group(2))).date()].append((m.group(1), name))
        for items in by_day.values():
            for (pid1, f1), (pid2, f2) in itertools.combinations(sorted(items), 2):
                if pid1 != pid2:
                    pairs.append((f1, f2, False, "auto"))
    return pairs


def make_embedder(model: str, norm: str):
    if model == "osnet":
        from app.vision.body_embedder import BodyEmbedder
        return BodyEmbedder()
    from app.vision.vit_body_embedder import VitBodyEmbedder
    return VitBodyEmbedder(norm_mode=norm)


def score_pairs(embedder, pairs: list) -> list:
    cache = {}

    def emb(name):
        if name not in cache:
            img = cv2.imread(os.path.join(UPLOADS, name))
            cache[name] = embedder.extract_embedding(img) if img is not None else None
        return cache[name]

    out = []  # (score, is_same, source, entry, exit)
    for f1, f2, same, src in pairs:
        e1, e2 = emb(f1), emb(f2)
        if e1 is None or e2 is None:
            continue
        out.append((float(np.dot(e1, e2)), same, src, f1, f2))
    return out


def stats(xs) -> str:
    if not xs:
        return "n=0"
    a = np.asarray(xs)
    return (f"n={len(a):<4} min={a.min():.3f}  p10={np.percentile(a, 10):.3f}  "
            f"median={np.median(a):.3f}  p90={np.percentile(a, 90):.3f}  max={a.max():.3f}")


def report(name: str, scored: list, verbose: bool) -> None:
    same = [s for s, y, *_ in scored if y]
    diff_lab = [s for s, y, src, *_ in scored if not y and src != "auto"]
    diff_all = [s for s, y, *_ in scored if not y]
    print(f"\n=== {name} ===")
    print(f"  same person        {stats(same)}")
    print(f"  different (labels) {stats(diff_lab)}")
    print(f"  different (all)    {stats(diff_all)}")
    if same and diff_all:
        gap = min(same) - max(diff_all)
        dprime = (np.mean(same) - np.mean(diff_all)) / np.sqrt(0.5 * (np.var(same) + np.var(diff_all)) + 1e-9)
        print(f"  separation: d'={dprime:.2f}  (lowest same - highest different = {gap:+.3f})")
        print("  threshold  accepts-same  accepts-different(labels)  accepts-different(all)")
        for t in np.arange(0.70, 0.951, 0.01):
            tpr = np.mean(np.asarray(same) >= t)
            fl = f"{int(np.sum(np.asarray(diff_lab) >= t))}/{len(diff_lab)}" if diff_lab else "-"
            fa = np.mean(np.asarray(diff_all) >= t)
            print(f"    {t:.2f}     {tpr:6.1%}        {fl:>10}               {fa:6.1%}")
        # Lowest threshold that accepts no different-person pair, and how many same pairs it keeps.
        safe = max(diff_all) + 0.005
        print(f"  zero-false-accept threshold ~{safe:.3f} keeps {np.mean(np.asarray(same) >= safe):.0%} of same-person pairs")
    if verbose:
        for s, y, src, f1, f2 in sorted(scored, key=lambda r: -r[0]):
            if src != "auto":
                print(f"    {s:.3f}  {'SAME' if y else 'DIFF'}  [{src}]  {f1}  vs  {f2}")


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--model", choices=["vit_b16", "osnet"], default="vit_b16")
    p.add_argument("--norm", default="all", help="clip | imagenet | clipreid | all (ViT only)")
    p.add_argument("--labels", default=os.path.join("logs", "exit_review_labels.jsonl"))
    p.add_argument("--pairs", action="append", help="CSV with entry,exit,label columns (repeatable)")
    p.add_argument("--auto-different", action="store_true")
    p.add_argument("-v", "--verbose", action="store_true", help="list every labelled pair with its score")
    args = p.parse_args()

    pairs = load_pairs(args)
    missing = sorted({f for a, b, *_ in pairs for f in (a, b) if not os.path.isfile(os.path.join(UPLOADS, f))})
    if missing:
        print(f"[warn] {len(missing)} snapshot(s) no longer on disk (retention or deleted), those pairs are skipped.")
    if not pairs:
        print("No labelled pairs found. Pass --pairs and/or --auto-different.")
        return

    norms = ["osnet"] if args.model == "osnet" else (
        ["clip", "imagenet", "clipreid"] if args.norm == "all" else [args.norm])
    for norm in norms:
        embedder = make_embedder(args.model, norm)
        if getattr(embedder, "session", None) is None:
            print(f"[error] model failed to load for {norm}")
            continue
        report(f"{args.model} / {norm}" if args.model != "osnet" else "osnet", score_pairs(embedder, pairs), args.verbose)


if __name__ == "__main__":
    main()
