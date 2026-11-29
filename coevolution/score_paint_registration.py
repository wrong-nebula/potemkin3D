#!/usr/bin/env python3
"""Background-independent registration score for painted tiles ($0; re-scores existing paint_bench output).

The pipeline's silhouette IoU thresholds colour distance from the corner median, so a studio
gradient or soft ground shadow counts as "foreground" and tanks the IoU even when the building is
painted exactly in place. This measures what matters for projection instead:

  contourMedianPx  median distance from the geometry silhouette to the nearest strong painted edge
  contourWithin3Px share of silhouette pixels with a painted edge within 3 px (at G-buffer resolution)
  robustIou        IoU after modelling the backdrop as a smooth quadratic fitted outside the building

Run with .venv-mapanything/bin/python (needs cv2):  score_paint_registration.py --views-dir V [--bench-dir B]
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import cv2
import numpy as np
from PIL import Image


def score_tile(tile_path: Path, geo_nrm_path: Path, G: int) -> dict:
    gm = np.frombuffer(geo_nrm_path.read_bytes(), dtype=np.float32).reshape((G, G, 4))[::-1, :, 3] > 0.5
    arr = np.asarray(Image.open(tile_path).convert("RGB").resize((G, G), Image.Resampling.BILINEAR), dtype=np.float32) / 255.0
    gray = cv2.GaussianBlur(arr.mean(axis=-1), (0, 0), 1.0)
    mag = np.hypot(cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3), cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3))
    edges = mag > np.percentile(mag, 88)
    dist = cv2.distanceTransform((~edges).astype(np.uint8), cv2.DIST_L2, 3)
    m8 = gm.astype(np.uint8)
    contour = (m8 - cv2.erode(m8, np.ones((3, 3), np.uint8))).astype(bool)
    rows = np.where(gm.any(axis=1))[0]
    contour[int(rows.max()) - 6:, :] = False                    # the foot meets a painted ground/shadow: not a silhouette test
    d = dist[contour]
    # smooth backdrop model fitted well away from the building
    far = cv2.dilate(m8, np.ones((61, 61), np.uint8)) == 0
    yy, xx = np.mgrid[0:G, 0:G].astype(np.float32) / G
    A = np.stack([np.ones_like(xx), xx, yy, xx * xx, yy * yy, xx * yy], axis=-1)
    fg = np.zeros((G, G), bool)
    if far.sum() > 500:
        coef = np.linalg.lstsq(A[far], arr[far], rcond=None)[0]
        fg = np.linalg.norm(arr - A @ coef, axis=-1) > 0.07
        fg[int(rows.max()) + 4:, :] = False
    iou = float((gm & fg).sum()) / max(1, int((gm | fg).sum()))
    return {"contourMedianPx": float(np.median(d)), "contourP90Px": float(np.percentile(d, 90)), "contourWithin3Px": float((d <= 3).mean()), "robustIou": iou}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--views-dir", required=True)
    ap.add_argument("--bench-dir", default=None)
    args = ap.parse_args()
    views_dir = Path(args.views_dir)
    bench = Path(args.bench_dir) if args.bench_dir else views_dir.parent / "paint_bench"
    views = json.loads((views_dir / "views.json").read_text())["views"]
    res_path = bench / "results.json"
    data = json.loads(res_path.read_text())
    for r in data["results"]:
        if not r.get("ok"):
            continue
        d = bench / "".join(c if c.isalnum() or c in ".-" else "_" for c in r["model"])
        tiles = [score_tile(d / f"{v['id']}_tile.png", views_dir / v["geoNrmBin"], int(v["gbuffSize"])) for v in views]
        r["registration"] = {k: round(float(np.mean([t[k] for t in tiles])), 3) for k in tiles[0]}
        r["registration"]["worstTileWithin3Px"] = round(min(t["contourWithin3Px"] for t in tiles), 3)
    data["registrationMetric"] = "contour chamfer to painted edges + quadratic-backdrop IoU (score_paint_registration.py)"
    res_path.write_text(json.dumps(data, indent=2))
    ok = sorted((r for r in data["results"] if r.get("ok")), key=lambda r: -r["registration"]["contourWithin3Px"])
    for r in ok:
        g = r["registration"]
        print(f"{r['model']:38s} within3px {g['contourWithin3Px']:.3f} (worst tile {g['worstTileWithin3Px']:.3f}) | median {g['contourMedianPx']:.2f} px p90 {g['contourP90Px']:.1f} | robust IoU {g['robustIou']:.3f} | pipeline IoU {r['meanIou']} | quality {r['bison']['meanQuality']} adm {r['bison']['admitted']}/{r['bison']['judged']} drift {r['bison']['maxPoseDrift']} | ${r['costUsd']:.3f}")


if __name__ == "__main__":
    main()
