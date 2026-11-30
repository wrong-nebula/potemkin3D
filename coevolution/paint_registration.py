#!/usr/bin/env python3
"""Paint-to-geometry registration: does a painted view sit on the blockout's silhouette?

Replaces the old "silhouette IoU" check, which thresholded colour distance from the top-corner median
and therefore counted studio gradients, vignettes and soft ground shadows as foreground (a correctly
placed Seedream paint scored 0.40 on it). This compares EDGES instead:

  1. strong painted edges, kept only where their orientation matches the blockout silhouette's
     (texture and backdrop edges at other angles are ignored),
  2. distance from every blockout silhouette pixel to the nearest such edge,
  3. a small search over shift (+/- 16 px at G) and scale (+/- 6 %) for the best alignment.

Per view it reports
  score        share of silhouette pixels with a matching painted edge within 3 px, as painted
  aligned      the same share after the best small shift/scale (what a snap could recover)
  dx, dy, s    that best alignment, in G-buffer pixels / scale about the silhouette centre
  medianPx     median silhouette-to-edge distance, as painted
  legacyIou    the old IoU, kept only for comparison

numpy + scipy + Pillow only, so it runs under the system python3 the painter and bakers use.

  paint_registration.py split-grid <grid.png> <out_dir> '<views json>'   (used by mv_grid_paint.mjs)
  paint_registration.py score-views --views-dir <dir>                    (re-score painted tiles)
  paint_registration.py bench --views-dir <dir> [--bench-dir <dir>]      (paint_model_bench results)
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage

# Calibrated on 2026-11-29 (docs/COEVOLUTION_V3_BENCHMARK.md §18, 52 labelled cases): every paint
# that sits on the blockout, or is off by a shift/scale the snap can undo, reaches an ALIGNED score
# >= 0.910; every bad case (a reframed paint, shift beyond the search range, 10 % scale, 4 deg rotation,
# edge clutter, blank) stays <= 0.893. The margin is narrow: treat 0.88-0.92 as a judgement call.
ACCEPT_ALIGNED = 0.90        # retry a grid when any measurable tile is below this
EDGE_PERCENTILE = 80         # painted pixels above this gradient percentile count as edges
MIN_OUTER_CUES = 300         # fewer outer-silhouette pixels than this (a close-up): add occlusion edges
WITHIN_PX = 3.0
TRUNC_PX = 6.0               # chamfer truncation for the alignment search
MAX_SHIFT_PX = 16
MAX_SCALE = 0.06


def load_geo_mask(nrm_path: Path, G: int) -> np.ndarray:
    return np.frombuffer(Path(nrm_path).read_bytes(), dtype=np.float32).reshape((G, G, 4))[::-1, :, 3] > 0.5


def load_geo_depth(pos_path: Path, G: int) -> np.ndarray:
    return np.frombuffer(Path(pos_path).read_bytes(), dtype=np.float32).reshape((G, G, 4))[::-1, :, 3].astype(np.float64)


def load_view_geometry(views_dir: Path, v: dict) -> tuple[np.ndarray, np.ndarray | None]:
    G = int(v["gbuffSize"])
    mask = load_geo_mask(Path(views_dir) / v["geoNrmBin"], G)
    pos = Path(views_dir) / v.get("geoPosBin", "")
    return mask, (load_geo_depth(pos, G) if v.get("geoPosBin") and pos.is_file() else None)


def _to_float_rgb(img, G: int) -> np.ndarray:
    im = img if isinstance(img, Image.Image) else Image.open(img)
    return np.asarray(im.convert("RGB").resize((G, G), Image.Resampling.BILINEAR), dtype=np.float32) / 255.0


def legacy_iou(rgb: np.ndarray, geo_mask: np.ndarray) -> float:
    """The old check, unchanged, for comparison only."""
    G = geo_mask.shape[0]
    bg = np.median(np.concatenate([rgb[:16, :16].reshape(-1, 3), rgb[:16, -16:].reshape(-1, 3)]), axis=0)
    fg = np.linalg.norm(rgb - bg[None, None, :], axis=-1) > 0.055
    ys = np.where(geo_mask.any(axis=1))[0]
    if len(ys):
        fg[min(G, int(ys.max()) + 4):, :] = False
    return float((geo_mask & fg).sum()) / max(1, int((geo_mask | fg).sum()))


N_BINS = 8                    # edge-orientation bins over 180 degrees; +/- 1 bin tolerance (~ +/- 34 deg)


def geometry_contours(geo_mask: np.ndarray, geo_depth: np.ndarray | None) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Registration cues of the blockout: the outer silhouette plus occlusion boundaries inside it
    (a tower in front of the nave, a roof edge in front of a wall), with each cue's edge orientation.

    Returns (points (N, 2) as x,y; orientation bin per point; geometry image used for orientation).
    The foot of the building is dropped: there paint meets a ground plane or shadow, not a backdrop.
    """
    inner = ndimage.binary_erosion(geo_mask, structure=np.ones((3, 3), bool), border_value=0)
    cue = geo_mask & ~inner
    rows = np.where(geo_mask.any(axis=1))[0]

    def trim(m):
        if len(rows):
            m[max(0, int(rows.max()) - 6):, :] = False
        m[:3, :] = m[-3:, :] = False
        m[:, :3] = m[:, -3:] = False
        return m

    cue = trim(cue)
    geo_img = geo_mask.astype(np.float64)
    # The outer silhouette against the backdrop is the most reliable cue (calibration: adding occlusion
    # edges everywhere lowered good and bad scores alike, since same-material occlusions paint weakly).
    # Use occlusion edges only when a close-up leaves too little outer silhouette to register against.
    if geo_depth is not None and geo_mask.any() and cue.sum() < MIN_OUTER_CUES:
        near = np.where(geo_mask, 1.0 / np.maximum(geo_depth, 1e-3), 0.0)
        near /= max(1e-9, near.max())
        geo_img = near
        d = np.where(geo_mask, geo_depth, np.inf)
        occl = np.zeros_like(geo_mask)
        for dy, dx in ((0, 1), (1, 0), (0, -1), (-1, 0)):
            nb = np.roll(d, (dy, dx), axis=(0, 1))
            occl |= geo_mask & np.isfinite(nb) & (nb > d * 1.15)          # this pixel occludes a farther one
        cue = trim(cue | occl)
    gi = ndimage.gaussian_filter(geo_img, 2.0)
    gx, gy = ndimage.sobel(gi, axis=1), ndimage.sobel(gi, axis=0)
    ys, xs = np.nonzero(cue)
    ang = np.mod(np.arctan2(gy[ys, xs], gx[ys, xs]), np.pi)
    bins = np.floor(ang / np.pi * N_BINS).astype(np.int64) % N_BINS
    return np.stack([xs, ys], axis=-1).astype(np.float64), bins, geo_img


def oriented_distance_maps(rgb: np.ndarray) -> np.ndarray:
    """(N_BINS, G, G): distance to the nearest strong painted edge whose orientation is within one bin."""
    G = rgb.shape[0]
    gray = ndimage.gaussian_filter(rgb.mean(axis=-1).astype(np.float64), 1.0)
    gx, gy = ndimage.sobel(gray, axis=1), ndimage.sobel(gray, axis=0)
    mag = np.hypot(gx, gy)
    # Global percentile (calibration: a band-local threshold or a stricter 85-88th percentile both
    # dropped real building edges and narrowed the good/bad margin).
    thr = np.percentile(mag, EDGE_PERCENTILE)
    strong = (mag > thr) & (mag > 1e-3)
    ebin = np.floor(np.mod(np.arctan2(gy, gx), np.pi) / np.pi * N_BINS).astype(np.int64) % N_BINS
    out = np.empty((N_BINS, G, G), dtype=np.float32)
    for k in range(N_BINS):
        sel = strong & ((ebin == k) | (ebin == (k - 1) % N_BINS) | (ebin == (k + 1) % N_BINS))
        out[k] = ndimage.distance_transform_edt(~sel) if sel.any() else 1e3
    return out


def register(rgb: np.ndarray, geo_mask: np.ndarray, geo_depth: np.ndarray | None = None, search: bool = True) -> dict:
    G = geo_mask.shape[0]
    P, bins, _ = geometry_contours(geo_mask, geo_depth)
    if len(P) < 150:
        # e.g. a close-up that the building fills: nothing to register against, so no verdict
        return {"measurable": False, "score": None, "aligned": None, "dx": 0.0, "dy": 0.0, "s": 1.0, "medianPx": None, "p90Px": None, "cuePx": int(len(P))}
    dts = oriented_distance_maps(rgb)
    ys, xs = np.nonzero(geo_mask)
    c = np.array([0.5 * (xs.min() + xs.max()), 0.5 * (ys.min() + ys.max())])

    def dists(s: float, dx: float, dy: float) -> np.ndarray:
        q = np.rint(c + s * (P - c) + np.array([dx, dy])).astype(np.int64)
        ok = (q[:, 0] >= 0) & (q[:, 0] < G) & (q[:, 1] >= 0) & (q[:, 1] < G)
        d = np.full(len(P), 1e3, dtype=np.float32)
        d[ok] = dts[bins[ok], q[ok, 1], q[ok, 0]]
        return d

    d0 = dists(1.0, 0.0, 0.0)
    best = (float(np.minimum(d0, TRUNC_PX).mean()), 1.0, 0.0, 0.0)
    if search:
        for s in np.arange(1.0 - MAX_SCALE, 1.0 + MAX_SCALE + 1e-9, 0.02):
            for dx in range(-MAX_SHIFT_PX, MAX_SHIFT_PX + 1, 2):
                for dy in range(-MAX_SHIFT_PX, MAX_SHIFT_PX + 1, 2):
                    cost = float(np.minimum(dists(s, dx, dy), TRUNC_PX).mean())
                    if cost < best[0]:
                        best = (cost, float(s), float(dx), float(dy))
        _, s0, x0, y0 = best
        for s in np.arange(s0 - 0.01, s0 + 0.0101, 0.005):
            for dx in range(int(x0) - 2, int(x0) + 3):
                for dy in range(int(y0) - 2, int(y0) + 3):
                    cost = float(np.minimum(dists(s, dx, dy), TRUNC_PX).mean())
                    if cost < best[0]:
                        best = (cost, float(s), float(dx), float(dy))
    _, s, dx, dy = best
    da = dists(s, dx, dy)
    return {
        "measurable": True,
        "score": round(float((d0 <= WITHIN_PX).mean()), 4),
        "aligned": round(float((da <= WITHIN_PX).mean()), 4),
        "dx": dx, "dy": dy, "s": round(s, 4),
        "centre": [round(float(c[0]), 1), round(float(c[1]), 1)],
        "medianPx": round(float(np.median(d0)), 2),
        "p90Px": round(float(np.percentile(d0, 90)), 2),
        "cuePx": int(len(P)),
    }


def score_image(img, geo_mask: np.ndarray, geo_depth: np.ndarray | None = None, search: bool = True) -> dict:
    rgb = _to_float_rgb(img, geo_mask.shape[0])
    r = register(rgb, geo_mask, geo_depth, search=search)
    r["legacyIou"] = round(legacy_iou(rgb, geo_mask), 4)
    return r


def view_weight(reg: dict | None) -> float:
    """Projection confidence for a view from its registration (replaces the old silhouette-IoU curve).

    Uses the aligned score, because the baker applies the found alignment (`snap`). A view that cannot
    be brought onto the silhouette is cut to almost nothing, as the old curve did for a low IoU.
    Unmeasurable views (close-ups) keep full weight.
    """
    if not reg or not reg.get("measurable", True) or reg.get("aligned") is None:
        return 1.0
    a = float(reg["aligned"])
    return a ** 8          # 0.96 -> 0.72, 0.91 -> 0.47, 0.85 -> 0.27, 0.79 -> 0.15, 0.5 -> 0.004


def snap(reg: dict | None, G: int, min_gain: float = 0.03) -> tuple[float, float, float, float, bool]:
    """(u_scale, u_shift, v_scale, v_shift, applied) mapping normalised geometry-image coordinates to
    painted-image coordinates: painted = c + s (geometry - c) + d. Applied only when the alignment
    gains at least `min_gain` of silhouette pixels; otherwise the identity."""
    if not reg or not reg.get("measurable") or reg.get("aligned") is None or reg["aligned"] - reg["score"] < min_gain:
        return 1.0, 0.0, 1.0, 0.0, False
    s = float(reg["s"])
    cx, cy = (float(x) / G for x in reg["centre"])
    return s, cx * (1.0 - s) + float(reg["dx"]) / G, s, cy * (1.0 - s) + float(reg["dy"]) / G, True


def split_grid(grid_path: Path, out_dir: Path, views: list[dict]) -> list[dict]:
    """Split the painted 2x2 grid into tiles exactly as mv_grid_paint.mjs always has, then score each."""
    im = Image.open(grid_path).convert("RGB")
    W, H = im.size
    hw, hh = W // 2, H // 2
    out = []
    for v, b in zip(views, [(0, 0, hw, hh), (hw, 0, W, hh), (0, hh, hw, H), (hw, hh, W, H)]):
        tile = im.crop(b).resize((1024, 1024), Image.Resampling.LANCZOS)
        tile.save(out_dir / f"{v['id']}_try.png")
        tile.resize((768, 768), Image.Resampling.LANCZOS).save(out_dir / f"{v['id']}_ref768.jpg", format="JPEG", quality=88, optimize=True)
        mask, depth = load_view_geometry(out_dir, v)
        r = score_image(tile, mask, depth)
        r["id"] = v["id"]
        out.append(r)
    return out


def summarize(tiles: list[dict]) -> dict:
    """Grid verdict over the measurable tiles. `meanRegistration` is as painted; `meanAligned` after the
    small shift/scale the baker will apply; `accepted` when every measurable tile's aligned score passes."""
    m = [t for t in tiles if t.get("measurable")]
    if not m:
        return {"meanRegistration": None, "meanAligned": None, "minAligned": None, "accepted": True, "measurableTiles": 0,
                "meanLegacyIou": round(float(np.mean([t["legacyIou"] for t in tiles])), 4) if tiles else None}
    return {
        "meanRegistration": round(float(np.mean([t["score"] for t in m])), 4),
        "meanAligned": round(float(np.mean([t["aligned"] for t in m])), 4),
        "minAligned": round(float(np.min([t["aligned"] for t in m])), 4),
        "accepted": bool(min(t["aligned"] for t in m) >= ACCEPT_ALIGNED),
        "measurableTiles": len(m),
        "meanLegacyIou": round(float(np.mean([t["legacyIou"] for t in tiles])), 4),
    }


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("split-grid")
    a.add_argument("grid")
    a.add_argument("out_dir")
    a.add_argument("views_json")
    b = sub.add_parser("score-views")
    b.add_argument("--views-dir", required=True)
    b.add_argument("--no-search", action="store_true")
    c = sub.add_parser("bench")
    c.add_argument("--views-dir", required=True)
    c.add_argument("--bench-dir", default=None)
    args = ap.parse_args()

    if args.cmd == "split-grid":
        tiles = split_grid(Path(args.grid), Path(args.out_dir), json.loads(args.views_json))
        print(json.dumps({"tiles": tiles, **summarize(tiles)}))
    elif args.cmd == "score-views":
        vd = Path(args.views_dir)
        views = json.loads((vd / "views.json").read_text())["views"]
        tiles = []
        for v in views:
            r = score_image(vd / v["painted"], *load_view_geometry(vd, v), search=not args.no_search)
            r["id"] = v["id"]
            tiles.append(r)
        print(json.dumps({"tiles": tiles, **summarize(tiles)}))
    else:
        vd = Path(args.views_dir)
        bench = Path(args.bench_dir) if args.bench_dir else vd.parent / "paint_bench"
        views = json.loads((vd / "views.json").read_text())["views"]
        res_path = bench / "results.json"
        data = json.loads(res_path.read_text())
        for r in data["results"]:
            if not r.get("ok"):
                continue
            d = bench / "".join(ch if ch.isalnum() or ch in ".-" else "_" for ch in r["model"])
            tiles = [score_image(d / f"{v['id']}_tile.png", *load_view_geometry(vd, v)) for v in views]
            r["registration"] = {**summarize(tiles), "tiles": tiles}
        data["registrationMetric"] = "oriented-edge chamfer (coevolution/paint_registration.py)"
        res_path.write_text(json.dumps(data, indent=2))
        for r in sorted((r for r in data["results"] if r.get("ok")), key=lambda r: -r["registration"]["meanAligned"]):
            g = r["registration"]
            print(f"{r['model']:38s} as painted {g['meanRegistration']:.3f} | aligned {g['meanAligned']:.3f} (min {g['minAligned']:.3f}) accepted={g['accepted']} | legacy IoU {g['meanLegacyIou']:.3f} | ${r.get('costUsd', 0):.3f}")


if __name__ == "__main__":
    sys.exit(main())
