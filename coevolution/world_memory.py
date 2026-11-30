#!/usr/bin/env python3
"""Persistent Hierarchical World Memory (`world_memory.py`).

Unifies:
  1. 3D Morton-Code (Z-order) Spatial Occupancy & Blocked-Clearance Index:
       - OCCUPIED        (buildings, walls, furniture, loverocks boulders)
       - RESERVED_CLEAR  (roads, Y-forks, doorway swing arcs, interior walkways, spinning rotors)
       - SUPPORT_SURFACE (floors, tabletops, shelves, gallery decks with exact Z)
  2. Placed 3D Camera Frustums + Influence Spheres (Tier-1 overview, Tier-2 building
     turnarounds & interior entry views) in ONE shared world coordinate frame.
  3. 3-Tier Hierarchical Spatial Bricks (Tier-1 Macro Shell -> Tier-2 Building/Room Bricks ->
     Tier-3 Micro Props & Rocks) with sub-1 KB `query_brick()` context retrieval so sculpting
     agents never suffer visual amnesia or carry 150 KB monoliths.

Usage:
  python3 coevolution/world_memory.py build --village-dir public/village-aerial
  python3 coevolution/world_memory.py query --memory public/village-aerial/world_memory.json --brick tavern
"""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
from typing import Any


# ── 30-bit 3D Morton Code (10 bits per axis -> 1024^3 = 256m cube at 0.25m voxels) ──
def _part1by2(n: int) -> int:
    n &= 0x3FF
    n = (n ^ (n << 16)) & 0xFF0000FF
    n = (n ^ (n << 8)) & 0x0300F00F
    n = (n ^ (n << 4)) & 0x030C30C3
    n = (n ^ (n << 2)) & 0x09249249
    return n


def morton3(ix: int, iy: int, iz: int) -> int:
    return (_part1by2(ix) << 2) | (_part1by2(iy) << 1) | _part1by2(iz)


class MortonWorldGrid:
    """Compact Morton-hashed 3D spatial occupancy & blocked-clearance grid."""

    OCCUPIED = 1
    RESERVED_CLEAR = 2
    SUPPORT_SURFACE = 4

    def __init__(self, cell_m: float = 0.25, origin: tuple[float, float, float] = (-64.0, -64.0, -8.0)):
        self.cell_m = cell_m
        self.origin = origin
        self.cells: dict[int, int] = {}
        self.owners: dict[int, str] = {}

    def _to_idx(self, x: float, y: float, z: float) -> tuple[int, int, int]:
        ox, oy, oz = self.origin
        return (
            max(0, min(1023, int(math.floor((x - ox) / self.cell_m)))),
            max(0, min(1023, int(math.floor((y - oy) / self.cell_m)))),
            max(0, min(1023, int(math.floor((z - oz) / self.cell_m)))),
        )

    def mark_obb(
        self,
        owner: str,
        cx: float,
        cy: float,
        z0: float,
        w: float,
        l: float,
        h: float,
        yaw_deg: float,
        flag: int,
    ) -> int:
        rad = math.radians(yaw_deg)
        c, s = math.cos(rad), math.sin(rad)
        hw, hl = w * 0.5, l * 0.5
        # Conservative AABB around rotated OBB, then exact local OBB test
        rx = abs(hw * c) + abs(hl * s)
        ry = abs(hw * s) + abs(hl * c)
        ix0, iy0, iz0 = self._to_idx(cx - rx, cy - ry, z0)
        ix1, iy1, iz1 = self._to_idx(cx + rx, cy + ry, z0 + h)
        ox, oy, _ = self.origin
        count = 0
        for ix in range(ix0, ix1 + 1):
            wx = ox + (ix + 0.5) * self.cell_m
            dx = wx - cx
            for iy in range(iy0, iy1 + 1):
                wy = oy + (iy + 0.5) * self.cell_m
                dy = wy - cy
                lx = dx * c + dy * s
                ly = -dx * s + dy * c
                if abs(lx) > hw or abs(ly) > hl:
                    continue
                for iz in range(iz0, iz1 + 1):
                    k = morton3(ix, iy, iz)
                    self.cells[k] = self.cells.get(k, 0) | flag
                    self.owners[k] = owner
                    count += 1
        return count

    def mark_polyline_corridor(
        self,
        owner: str,
        pts_xy: list[list[float]],
        half_width: float,
        z0: float,
        z1: float,
        flag: int,
    ) -> int:
        count = 0
        step = max(self.cell_m * 0.8, 0.2)
        for i in range(len(pts_xy) - 1):
            ax, ay = float(pts_xy[i][0]), float(pts_xy[i][1])
            bx, by = float(pts_xy[i + 1][0]), float(pts_xy[i + 1][1])
            seg_len = math.hypot(bx - ax, by - ay)
            if seg_len < 1e-4:
                continue
            yaw = math.degrees(math.atan2(by - ay, bx - ax))
            count += self.mark_obb(
                owner,
                0.5 * (ax + bx),
                0.5 * (ay + by),
                z0,
                seg_len + half_width * 0.5,
                half_width * 2.0,
                max(self.cell_m, z1 - z0),
                yaw,
                flag,
            )
        return count

    def check_point(self, x: float, y: float, z: float) -> tuple[int, str | None]:
        k = morton3(*self._to_idx(x, y, z))
        return self.cells.get(k, 0), self.owners.get(k)

    def stats(self) -> dict[str, int]:
        occ = sum(1 for v in self.cells.values() if v & self.OCCUPIED)
        res = sum(1 for v in self.cells.values() if v & self.RESERVED_CLEAR)
        sup = sum(1 for v in self.cells.values() if v & self.SUPPORT_SURFACE)
        both = sum(1 for v in self.cells.values() if (v & self.OCCUPIED) and (v & self.RESERVED_CLEAR))
        return {
            "cell_m": self.cell_m,
            "total_morton_voxels": len(self.cells),
            "occupied_voxels": occ,
            "reserved_clear_voxels": res,
            "support_surface_voxels": sup,
            "conflict_voxels": both,
        }


def build_village_world_memory(village_dir: Path) -> dict[str, Any]:
    man_p = village_dir / "village_manifest.json"
    man = json.loads(man_p.read_text())
    grid = MortonWorldGrid(cell_m=0.25)

    frustums: list[dict[str, Any]] = []
    bricks: list[dict[str, Any]] = []

    # ── Tier-1: Aerial Sky-View Drone Frustum (Macro 360 Shell) ──
    frustums.append({
        "id": "sky_view_aerial",
        "tier": 1,
        "kind": "exterior_overview",
        "image": "/village-aerial/sky_view.png",
        "pos_zup": [0.0, -34.0, 26.5],
        "target_zup": [0.0, 2.0, 1.5],
        "fov_deg": 42.0,
        "aspect": 16.0 / 9.0,
        "sphere_center_zup": [0.0, 2.0, 2.0],
        "sphere_radius_m": 28.0,
        "color": "#38bdf8",
    })

    # Mark RESERVED_CLEAR corridors for all roads
    for rd in man.get("roads") or []:
        pts = rd.get("polyline_world_xy") or rd.get("polyline_xy") or []
        hw = float(rd.get("width_m", 3.2)) * 0.5 + 0.25
        if len(pts) >= 2:
            grid.mark_polyline_corridor(f"road:{rd['id']}", pts, hw, -0.5, 2.8, MortonWorldGrid.RESERVED_CLEAR)

    # Mark OCCUPIED for dry-stone walls, fences & rocks
    for wl in man.get("walls") or []:
        pts = wl.get("polyline_world_xy") or wl.get("polyline_xy") or []
        if len(pts) >= 2:
            grid.mark_polyline_corridor(f"wall:{wl['id']}", pts, 0.35, 0.0, float(wl.get("height_m", 1.1)), MortonWorldGrid.OCCUPIED)
    for fn in man.get("fences") or []:
        pts = fn.get("polyline_world_xy") or fn.get("polyline_xy") or []
        if len(pts) >= 2:
            grid.mark_polyline_corridor(f"fence:{fn['id']}", pts, 0.18, 0.0, 1.05, MortonWorldGrid.OCCUPIED)
    for rk in man.get("rocks") or []:
        xy = rk.get("world_pos_xy") or [0.0, 0.0]
        r = float(rk.get("radius_m", 0.7))
        h = float(rk.get("height_m", r * 1.1))
        grid.mark_obb(f"rock:{rk['id']}", xy[0], xy[1], 0.0, r * 2, r * 2, h, 0.0, MortonWorldGrid.OCCUPIED)

    # ── Tier-2: Building Bricks + Exterior Turnaround Frustums + Coupled Interior Frustums ──
    for bld in man.get("buildings") or []:
        bid = bld["id"]
        bx, by = float(bld["world_pos_xy"][0]), float(bld["world_pos_xy"][1])
        bz = float(bld.get("z_ground", 0.0))
        bw, bl, bh = [float(x) for x in bld["footprint_w_l_h"]]
        yaw = float(bld.get("yaw_deg", 0.0))

        # Mark exterior shell footprint occupied + floor support surface + front doorway swing arc clear!
        grid.mark_obb(f"building:{bid}", bx, by, bz, bw, bl, bh, yaw, MortonWorldGrid.OCCUPIED)
        grid.mark_obb(f"floor:{bid}", bx, by, bz, bw - 0.8, bl - 0.8, 0.3, yaw, MortonWorldGrid.SUPPORT_SURFACE)

        # Front doorway portal position in world Z-up (local front is -Y, rotated by yaw!)
        rad = math.radians(yaw)
        fx, fy = math.sin(rad), -math.cos(rad)  # local (0, -1) rotated by yaw around Z
        door_x = bx + fx * (bl * 0.5)
        door_y = by + fy * (bl * 0.5)
        grid.mark_obb(f"door_swing:{bid}", door_x + fx * 0.6, door_y + fy * 0.6, bz, 1.8, 2.4, 2.4, yaw, MortonWorldGrid.RESERVED_CLEAR)

        brick_frustums: list[str] = ["sky_view_aerial"]

        # Register overview-conditioned per-element 2x2 turnaround frustums if generated
        el_views_p = village_dir / "elements" / bid / "views.json"
        if el_views_p.exists():
            ev = json.loads(el_views_p.read_text())
            for v in ev.get("views") or []:
                # Convert element-local Y-up camera to village world Z-up!
                lp = v["position"]
                lx, ly, lz = float(lp[0]), float(-lp[2]), float(lp[1])
                c, s = math.cos(rad), math.sin(rad)
                wx = bx + lx * c - ly * s
                wy = by + lx * s + ly * c
                wz = bz + lz
                fid = f"{bid}_ext_{v['id']}"
                brick_frustums.append(fid)
                frustums.append({
                    "id": fid,
                    "tier": 2,
                    "kind": "element_turnaround",
                    "owner": bid,
                    "image": f"/village-aerial/elements/{bid}/{v['id']}_ref768.jpg",
                    "pos_zup": [round(wx, 3), round(wy, 3), round(wz, 3)],
                    "target_zup": [round(bx, 3), round(by, 3), round(bz + bh * 0.45, 3)],
                    "fov_deg": float(v.get("fov", 44)),
                    "aspect": 1.0,
                    "sphere_center_zup": [round(bx, 3), round(by, 3), round(bz + bh * 0.45, 3)],
                    "sphere_radius_m": round(max(bw, bl, bh) * 0.78, 2),
                    "color": "#f59e0b",
                })

        # Register coupled interior eye-level frustum anchored RIGHT INSIDE the doorway portal!
        int_img = village_dir / "interiors" / bid / "scene_input.png"
        int_man_p = village_dir / "interiors" / bid / "scene_manifest.json"
        interior_props_count = 0
        if int_img.exists():
            fid = f"{bid}_interior_entry"
            brick_frustums.append(fid)
            eye_x = door_x - fx * 0.55  # 0.55m inside doorway looking toward back wall
            eye_y = door_y - fy * 0.55
            tgt_x = bx - fx * (bl * 0.35)
            tgt_y = by - fy * (bl * 0.35)
            frustums.append({
                "id": fid,
                "tier": 2,
                "kind": "interior_entry",
                "owner": bid,
                "image": f"/village-aerial/interiors/{bid}/scene_input.png",
                "pos_zup": [round(eye_x, 3), round(eye_y, 3), round(bz + 1.65, 3)],
                "target_zup": [round(tgt_x, 3), round(tgt_y, 3), round(bz + 1.55, 3)],
                "fov_deg": 65.0,
                "aspect": 16.0 / 9.0,
                "sphere_center_zup": [round(bx, 3), round(by, 3), round(bz + bh * 0.35, 3)],
                "sphere_radius_m": round(max(bw, bl) * 0.62, 2),
                "color": "#4ade80",
            })
            if int_man_p.exists():
                im = json.loads(int_man_p.read_text())
                interior_props_count = len(im.get("furniture") or []) + len(im.get("small_props") or []) + len(im.get("fixtures") or [])

        bricks.append({
            "id": bid,
            "tier": 2,
            "name": bld.get("name", bid),
            "importance": bld.get("importance", "hero"),
            "importance_score": bld.get("importance_score", 0.8),
            "world_pos_zup": [round(bx, 3), round(by, 3), round(bz, 3)],
            "yaw_deg": yaw,
            "footprint_wlh": [bw, bl, bh],
            "door_portal_zup": [round(door_x, 3), round(door_y, 3), round(bz, 3)],
            "door_outward_xy": [round(fx, 4), round(fy, 4)],
            "frustum_ids": brick_frustums,
            "interior_detected_items": interior_props_count,
        })

    out = {
        "schema": "world-memory-v1",
        "site": village_dir.name,
        "morton_grid": grid.stats(),
        "tiers": {
            "tier1_macro_shell": 1,
            "tier2_building_bricks": len(bricks),
            "tier3_site_elements": len(man.get("rocks") or []) + len(man.get("props") or []) + len(man.get("walls") or []) + len(man.get("fences") or []),
        },
        "frustums": frustums,
        "bricks": bricks,
    }
    out_p = village_dir / "world_memory.json"
    out_p.write_text(json.dumps(out, indent=2))
    return out


def query_brick(memory_path: Path, brick_id: str) -> dict[str, Any]:
    mem = json.loads(memory_path.read_text())
    brick = next((b for b in mem["bricks"] if b["id"] == brick_id), None)
    if not brick:
        raise SystemExit(f"Brick '{brick_id}' not found in {memory_path}")
    bx, by, bz = brick["world_pos_zup"]
    fmap = {f["id"]: f for f in mem["frustums"]}
    linked = [fmap[fid] for fid in brick["frustum_ids"] if fid in fmap]
    # Also find neighboring bricks within 14m so the agent knows nearby context without reading whole site
    neighbors = []
    for o in mem["bricks"]:
        if o["id"] == brick_id:
            continue
        ox, oy, _ = o["world_pos_zup"]
        d = math.hypot(ox - bx, oy - by)
        if d <= 16.0:
            neighbors.append({"id": o["id"], "dist_m": round(d, 2), "world_pos_zup": o["world_pos_zup"]})
    return {
        "brick": brick,
        "morton_stats": mem["morton_grid"],
        "relevant_frustums": linked,
        "nearby_bricks": neighbors,
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("build")
    b.add_argument("--village-dir", required=True)
    q = sub.add_parser("query")
    q.add_argument("--memory", required=True)
    q.add_argument("--brick", required=True)
    args = ap.parse_args()

    if args.cmd == "build":
        res = build_village_world_memory(Path(args.village_dir).resolve())
        print(json.dumps({
            "ok": True,
            "morton": res["morton_grid"],
            "tiers": res["tiers"],
            "frustums": len(res["frustums"]),
            "bricks": [b["id"] for b in res["bricks"]],
        }, indent=2))
    else:
        print(json.dumps(query_brick(Path(args.memory).resolve(), args.brick), indent=2))


if __name__ == "__main__":
    main()
