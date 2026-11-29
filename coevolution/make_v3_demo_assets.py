#!/usr/bin/env python3
"""Prepare the assets and timeline facts for the Co-Evolution v3 tech-demo video ($0, local).

Reads a finished run (`public/<prefix>/state.json` + per-generation folders) and writes
`public/<prefix>/demo/`:
  demo.json                 per-generation facts the page captions use (all numbers come from the run)
  gen0_registration.png     2x2: blockout silhouette over each painted view, as painted (red) and after the snap (green)
  gen0_delta_grid.png       2x2 MapAnything signed metric displacement maps
  genN_turns.png            sculptor preview strip for each generation (from agent_turn_*.png)

  python3 coevolution/make_v3_demo_assets.py --run public/coevolution-chapel-v3-klein [--log <timestamped run log>]
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

sys.path.insert(0, str(Path(__file__).resolve().parent))
import paint_registration as pr  # noqa: E402


def font(size: int):
    for fp in ("/System/Library/Fonts/SFNS.ttf", "/System/Library/Fonts/Helvetica.ttc"):
        if Path(fp).exists():
            try:
                return ImageFont.truetype(fp, size)
            except Exception:
                pass
    return ImageFont.load_default()


def read_json(p: Path):
    return json.loads(p.read_text()) if p.is_file() else None


def registration_grid(views_dir: Path, out: Path, size: int = 1024) -> list[dict]:
    views = json.loads((views_dir / "views.json").read_text())["views"]
    cell = size // 2
    sheet = Image.new("RGB", (size, size), (18, 19, 23))
    regs = []
    for i, v in enumerate(views[:4]):
        mask, depth = pr.load_view_geometry(views_dir, v)
        reg = pr.score_image(views_dir / v["painted"], mask, depth)
        regs.append({"id": v["id"], **{k: reg.get(k) for k in ("score", "aligned", "dx", "dy", "s")}})
        P, _, _ = pr.geometry_contours(mask, depth)
        im = Image.open(views_dir / v["painted"]).convert("RGB").resize((cell, cell), Image.Resampling.LANCZOS)
        dr = ImageDraw.Draw(im)
        k = cell / mask.shape[0]
        c = np.array(reg.get("centre") or [mask.shape[0] / 2] * 2)
        Q = c + reg["s"] * (P - c) + np.array([reg["dx"], reg["dy"]]) if reg.get("measurable") else P
        for pts, col in ((P, (248, 92, 84)), (Q, (64, 222, 128))):
            for x, y in pts:
                dr.rectangle([x * k - 0.6, y * k - 0.6, x * k + 0.6, y * k + 0.6], fill=col)
        sheet.paste(im, ((i % 2) * cell, (i // 2) * cell))
    sheet.save(out)
    return regs


def delta_grid(views_dir: Path, out: Path, size: int = 1024) -> bool:
    views = json.loads((views_dir / "views.json").read_text())["views"][:4]
    paths = [views_dir / f"{v['id']}_mapanything_delta.png" for v in views]
    if not all(p.is_file() for p in paths):
        return False
    cell = size // 2
    sheet = Image.new("RGB", (size, size), (18, 19, 23))
    for i, p in enumerate(paths):
        sheet.paste(Image.open(p).convert("RGB").resize((cell, cell), Image.Resampling.LANCZOS), ((i % 2) * cell, (i // 2) * cell))
    sheet.save(out)
    return True


def turns_strip(gen_dir: Path, out: Path, n: int = 6, cell: int = 420) -> int:
    turns = sorted(gen_dir.glob("agent_turn_*.png"), key=lambda p: int(re.findall(r"\d+", p.stem)[-1]))
    if not turns:
        return 0
    pick = [turns[round(i * (len(turns) - 1) / max(1, n - 1))] for i in range(min(n, len(turns)))]
    pick = list(dict.fromkeys(pick))
    sheet = Image.new("RGB", (cell * 3, cell * ((len(pick) + 2) // 3)), (18, 19, 23))
    f = font(22)
    for i, p in enumerate(pick):
        im = Image.open(p).convert("RGB")
        im.thumbnail((cell, cell))
        tile = Image.new("RGB", (cell, cell), (18, 19, 23))
        tile.paste(im, ((cell - im.width) // 2, (cell - im.height) // 2))
        ImageDraw.Draw(tile).text((12, 10), f"turn {int(re.findall(r'[0-9]+', p.stem)[-1])}", fill=(236, 232, 224), font=f)
        sheet.paste(tile, ((i % 3) * cell, (i // 3) * cell))
    sheet.save(out)
    return len(turns)


def turn_frames(gen_dir: Path, out_dir: Path, gen: int, size: int = 768) -> list[dict]:
    """Top-left quadrant (iso view with wireframe) of each sculptor preview, for a flipbook."""
    frames = []
    for p in sorted(gen_dir.glob("agent_turn_*.png"), key=lambda q: int(re.findall(r"\d+", q.stem)[-1])):
        im = Image.open(p).convert("RGB")
        w, h = im.size
        crop = im.crop((0, int(h * 0.025), w // 2, h // 2)).resize((size, int(size * (h / 2 - h * 0.025) / (w / 2))), Image.Resampling.LANCZOS)
        name = f"gen{gen}_turn_{int(re.findall(r'[0-9]+', p.stem)[-1]):02d}.png"
        crop.save(out_dir / name)
        frames.append({"file": name, "turn": int(re.findall(r"[0-9]+", p.stem)[-1])})
    return frames


def code_added(gen_dir: Path, n: int = 18, width: int = 96) -> list[str]:
    """First added lines of the sculptor's code diff (what it actually wrote)."""
    f = gen_dir / "code_diff.txt"
    if not f.is_file():
        return []
    out = []
    for ln in f.read_text(errors="ignore").splitlines():
        if ln.startswith("+") and not ln.startswith("+++"):
            body = ln[1:].rstrip()
            if body.strip():
                out.append(body[:width])
        if len(out) >= n:
            break
    return out


def stage_times(log: Path | None) -> dict:
    """Wall-clock per generation from a run log whose lines start with HH:MM:SS (run_coevolution_v3 | timestamp)."""
    if not log or not log.is_file():
        return {}
    first, last, gen_start = None, None, {}
    for line in log.read_text(errors="ignore").splitlines():
        m = re.match(r"(\d\d):(\d\d):(\d\d) (.*)", line)
        if not m:
            continue
        t = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + int(m.group(3))
        if first is None:
            first = t
        while t < (last or t) - 6 * 3600:       # past midnight
            t += 86400
        last = t
        g = re.search(r"▶ Gen (\d+)", m.group(4))
        if g and int(g.group(1)) not in gen_start:
            gen_start[int(g.group(1))] = t - first
    return {"totalMinutes": round((last - first) / 60.0, 1) if first is not None else None, "genStartMinutes": {str(k): round(v / 60.0, 1) for k, v in sorted(gen_start.items())}}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--run", required=True, help="public/<prefix> folder of a finished run")
    ap.add_argument("--log", default=None)
    args = ap.parse_args()
    run = Path(args.run)
    out = run / "demo"
    out.mkdir(exist_ok=True)
    st = json.loads((run / "state.json").read_text())

    gens = []
    total_paint = 0.0
    for i, g in enumerate(st["generations"]):
        gd = run / f"gen{i}"
        if g.get("status") != "complete" or not (gd / "model.glb").is_file():
            break                       # only finished generations, in order
        geo, phys = g.get("geometry") or {}, g.get("physics") or {}
        views = read_json(gd / "views" / "views.json") or {}
        meta = read_json(gd / "views" / "mapanything_meta.json") or {}
        props = read_json(gd / "proposals" / "proposals.json") or {}
        bake = read_json(gd / "projected" / "bake.manifest.json") or {}
        turns = g.get("agentTurns") or []
        sculpt_cost = round(sum(float(t.get("costUsd") or 0) for t in turns), 4)
        paint_cost = float(views.get("paintCostUsd") or 0)
        total_paint += paint_cost
        n_turns = turns_strip(gd, out / f"gen{i}_turns.png") if i > 0 else 0
        gens.append({
            "gen": i,
            "triangles": geo.get("triangles"), "details": geo.get("details0x8007"), "materials": len(geo.get("materials") or []),
            "physicsScore": phys.get("physicsScore"), "bellFreeSpin": (phys.get("spinTest") or {}).get("freeSpin"),
            "sculptTurns": len(turns) or n_turns, "sculptCostUsd": sculpt_cost, "paintCostUsd": round(paint_cost, 4),
            "paintModel": views.get("paintModel") or views.get("painter"),
            "registration": views.get("meanRegistration"), "registrationAligned": views.get("meanAlignedRegistration"),
            "noiseFloorMm": meta.get("metricNoiseFloorMm"), "depthRuntimeS": meta.get("runtime_s"), "depthDevice": meta.get("device"),
            "proposals": len(props.get("proposals") or []), "tier1": props.get("tier1Count"), "tier2": props.get("tier2Count"),
            "suppressedPct": props.get("suppressedHallucinationPct"), "meanResidualDeg": props.get("meanResidualDeg"),
            "overlapPsnrDb": (bake.get("metricPom") or {}).get("overlapPsnrDb_gated"), "atlas": bake.get("atlas"),
            "hasTurns": (out / f"gen{i}_turns.png").is_file(),
            "hasXray": (gd / "mujoco_xray.png").is_file(),
            "summary": (g.get("agentSummary") or "")[:400],
            "turnFrames": turn_frames(gd, out, i) if i > 0 else [],
            "codeAdded": code_added(gd) if i > 0 else [],
        })
    regs = registration_grid(run / "gen0" / "views", out / "gen0_registration.png")
    has_delta = delta_grid(run / "gen0" / "views", out / "gen0_delta_grid.png")
    v0 = read_json(run / "gen0" / "views" / "views.json") or {}
    demo = {
        "title": st.get("title"), "paintModel": v0.get("paintModel") or v0.get("painter"),
        "costUsd": st.get("costUsd"), "totalCostUsd": round(float((st.get("costUsd") or {}).get("openrouter") or 0), 4),
        "gens": gens, "gen0Registration": regs, "hasDeltaGrid": has_delta,
        "cameras": [{"id": v["id"], "position": v["position"], "target": v["target"], "fov": v["fov"]} for v in v0.get("views", [])],
        "timing": stage_times(Path(args.log) if args.log else None),
    }
    (out / "demo.json").write_text(json.dumps(demo, indent=2))
    print(json.dumps({"ok": True, "gens": len(gens), "out": str(out), "totalCostUsd": demo["totalCostUsd"], "timing": demo["timing"]}))


if __name__ == "__main__":
    main()
