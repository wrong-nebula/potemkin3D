#!/usr/bin/env node
/**
 * Procedural generator for `samples/riad.glb` — a richly articulated Moroccan Riad courtyard
 * designed to showcase high-precision color & material editing (e.g. Ideogram 4.6 2K/4K),
 * AVM autoregressive 3D reprojection, pose-ranked co-visibility cleanup, and PATINA PBR relief.
 *
 * Pure Node + Three.js (no Blender required). Writes a clean binary glTF 2.0 (.glb) with 12 named
 * semantic parts, outward-facing normals, and clean per-triangle planar UVs packed cleanly in [0, 1]^2.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_PATH = path.join(ROOT, 'samples', 'riad.glb');

/** Collects non-indexed triangles per named architectural part with world-scale planar UVs. */
class PartBuilder {
  constructor() {
    this.parts = new Map();
    this.primCounter = 0;
  }
  get(name) {
    let p = this.parts.get(name);
    if (!p) {
      p = { pos: [], nrm: [], uv: [], islandKeys: [] };
      this.parts.set(name, p);
    }
    return p;
  }
  addGeometry(name, geom) {
    const g = geom.index ? geom.toNonIndexed() : geom.clone();
    g.computeVertexNormals();
    const pos = g.getAttribute('position');
    const nrm = g.getAttribute('normal');
    const p = this.get(name);
    const primId = this.primCounter++;
    const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
    const e1 = new THREE.Vector3(), e2 = new THREE.Vector3(), fn = new THREE.Vector3();
    const tAxis = new THREE.Vector3(), bAxis = new THREE.Vector3();
    for (let i = 0; i < pos.count; i += 3) {
      a.fromBufferAttribute(pos, i);
      b.fromBufferAttribute(pos, i + 1);
      c.fromBufferAttribute(pos, i + 2);
      // Skip degenerate zero-area triangles
      e1.subVectors(b, a);
      e2.subVectors(c, a);
      fn.crossVectors(e1, e2);
      if (fn.lengthSq() < 1e-10) continue;
      fn.normalize();
      // Orthonormal tangent basis on the face's exact plane (guarantees zero foreshortening or overlap!)
      const ref = Math.abs(fn.y) < 0.92 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
      tAxis.crossVectors(ref, fn).normalize();
      bAxis.crossVectors(fn, tAxis).normalize();

      const planeD = Math.round(fn.dot(a) * 10);
      const key = `${primId}:${Math.round(fn.x * 4)},${Math.round(fn.y * 4)},${Math.round(fn.z * 4)}:${planeD}`;
      p.islandKeys.push(key);
      for (const v of [a, b, c]) {
        p.pos.push(v.x, v.y, v.z);
        p.nrm.push(fn.x, fn.y, fn.z);
        p.uv.push(v.dot(tAxis), v.dot(bAxis));
      }
    }
  }
  addBox(name, x0, y0, z0, x1, y1, z1) {
    const w = Math.abs(x1 - x0), h = Math.abs(y1 - y0), d = Math.abs(z1 - z0);
    if (w < 1e-4 || h < 1e-4 || d < 1e-4) return;
    const g = new THREE.BoxGeometry(w, h, d);
    g.translate((x0 + x1) * 0.5, (y0 + y1) * 0.5, (z0 + z1) * 0.5);
    this.addGeometry(name, g);
  }
  addCylinder(name, cx, y0, cz, rTop, rBot, h, segs = 8) {
    const g = new THREE.CylinderGeometry(rTop, rBot, h, segs);
    g.translate(cx, y0 + h * 0.5, cz);
    this.addGeometry(name, g);
  }
  addSlopedPrism(name, x0, x1, z0, z1, yFront, yBack, thickness, axis = 'z') {
    // Sloped roof eave slab for terracotta parapet tiles
    const shape = new THREE.Shape();
    const span = axis === 'z' ? Math.abs(z1 - z0) : Math.abs(x1 - x0);
    const len = axis === 'z' ? Math.abs(x1 - x0) : Math.abs(z1 - z0);
    shape.moveTo(0, yFront);
    shape.lineTo(span, yBack);
    shape.lineTo(span, yBack + thickness);
    shape.lineTo(0, yFront + thickness);
    shape.closePath();
    const g = new THREE.ExtrudeGeometry(shape, { depth: len, bevelEnabled: false });
    if (axis === 'z') {
      // shape X -> Z, extrude Z -> X
      const rot = new THREE.Matrix4().makeRotationY(-Math.PI / 2);
      g.applyMatrix4(rot);
      // Now shape X runs along +Z, depth runs along -X
      const flipZ = z1 < z0;
      if (flipZ) {
        g.scale(1, 1, -1);
        // Fix winding after mirror
        const pos = g.getAttribute('position');
        for (let i = 0; i < pos.count; i += 3) {
          const tx = pos.getX(i + 1), ty = pos.getY(i + 1), tz = pos.getZ(i + 1);
          pos.setXYZ(i + 1, pos.getX(i + 2), pos.getY(i + 2), pos.getZ(i + 2));
          pos.setXYZ(i + 2, tx, ty, tz);
        }
      }
      g.translate(Math.max(x0, x1), 0, z0);
    } else {
      // shape X -> X, extrude Z -> Z
      const flipX = x1 < x0;
      if (flipX) {
        g.scale(-1, 1, 1);
        const pos = g.getAttribute('position');
        for (let i = 0; i < pos.count; i += 3) {
          const tx = pos.getX(i + 1), ty = pos.getY(i + 1), tz = pos.getZ(i + 1);
          pos.setXYZ(i + 1, pos.getX(i + 2), pos.getY(i + 2), pos.getZ(i + 2));
          pos.setXYZ(i + 2, tx, ty, tz);
        }
      }
      g.translate(x0, 0, Math.min(z0, z1));
    }
    this.addGeometry(name, g);
  }
}

const B = new PartBuilder();

// Courtyard dimensions: outer walls at +-7.0m, gallery colonnade at +-4.2m, ceiling at 3.85m, parapet at 6.85m
const OUTER = 7.0;
const WALL_T = 0.45;
const COL = 4.2;
const GAL_Y = 0.24;
const ARCH_SPRING = 2.55;
const GAL_CEIL = 3.85;
const TOP_Y = 6.85;

// 1. Central courtyard Zellige mosaic floor (y = 0) & raised perimeter gallery floor (y = 0.24)
B.addBox('zellige floor', -4.25, -0.15, -4.25, 4.25, 0.0, 4.25);
// Raised perimeter gallery walkway slabs (4 strips around the open courtyard)
B.addBox('zellige floor', -OUTER, -0.15, -OUTER, OUTER, GAL_Y, -4.15);
B.addBox('zellige floor', -OUTER, -0.15, 4.15, OUTER, GAL_Y, OUTER);
B.addBox('zellige floor', -OUTER, -0.15, -4.15, -4.15, GAL_Y, 4.15);
B.addBox('zellige floor', 4.15, -0.15, -4.15, OUTER, GAL_Y, 4.15);

// 2. Central Octagonal Carved Marble & Emerald Zellige Fountain
B.addCylinder('fountain basin', 0, 0.0, 0, 1.62, 1.68, 0.16, 8);
// Octagonal fountain wall built from 8 crisp segments aligned flush with the octagonal plinth
const R_OUT = 1.38, R_IN = 1.12;
for (let k = 0; k < 8; k++) {
  const am = (k + 0.5) * (Math.PI / 4);
  const segLen = 2 * R_OUT * Math.sin(Math.PI / 8) + 0.08;
  const g = new THREE.BoxGeometry(segLen, 0.64, R_OUT - R_IN);
  g.rotateY(-am + Math.PI / 2);
  const rMid = (R_OUT + R_IN) * 0.5;
  g.translate(Math.cos(am) * rMid, 0.16 + 0.32, Math.sin(am) * rMid);
  B.addGeometry('fountain basin', g);
}
// Central carved marble pedestal & bowl
B.addCylinder('fountain basin', 0, 0.16, 0, 0.28, 0.36, 0.72, 8);
B.addCylinder('fountain basin', 0, 0.88, 0, 0.48, 0.26, 0.22, 8);
B.addCylinder('fountain basin', 0, 1.10, 0, 0.14, 0.22, 0.24, 8);
// 3. Fountain water surface (still turquoise pool)
B.addCylinder('fountain water', 0, 0.62, 0, 1.13, 1.13, 0.06, 8);

// 4. Arcade Columns (12 octagonal columns at courtyard ring +-4.2m: corners + 2 per side at +-1.4m)
const colCoords = [
  [-COL, -COL], [-1.4, -COL], [1.4, -COL], [COL, -COL],
  [-COL, COL], [-1.4, COL], [1.4, COL], [COL, COL],
  [-COL, -1.4], [-COL, 1.4], [COL, -1.4], [COL, 1.4],
];
for (const [cx, cz] of colCoords) {
  B.addBox('arcade columns', cx - 0.28, GAL_Y, cz - 0.28, cx + 0.28, GAL_Y + 0.26, cz + 0.28);       // plinth
  B.addCylinder('arcade columns', cx, GAL_Y + 0.26, cz, 0.19, 0.21, ARCH_SPRING - GAL_Y - 0.52, 8); // octagonal shaft
  B.addCylinder('arcade columns', cx, ARCH_SPRING - 0.26, cz, 0.29, 0.19, 0.26, 8);                  // carved capital
}

// 5. Sculpted Horseshoe Arches & Arcade Spandrels along all 4 sides (3 bays of 2.8m each)
function addArchBay(x0, z0, x1, z1) {
  const dx = x1 - x0, dz = z1 - z0;
  const span = Math.hypot(dx, dz);
  const angle = Math.atan2(dz, dx);
  const mx = (x0 + x1) * 0.5, mz = (z0 + z1) * 0.5;
  const thick = 0.42;
  const archH = GAL_CEIL - ARCH_SPRING; // 1.30m
  const clearR = Math.min(span * 0.40, 1.02);

  // Build authentic spandrel wall with semicircular/horseshoe arch cutout using THREE.Shape
  const shape = new THREE.Shape();
  shape.moveTo(-span * 0.5, 0);
  shape.lineTo(-span * 0.5, archH);
  shape.lineTo(span * 0.5, archH);
  shape.lineTo(span * 0.5, 0);
  // Horseshoe arch profile curving smoothly above springline
  const segs = 14;
  for (let s = 0; s <= segs; s++) {
    const theta = -0.18 + (Math.PI + 0.36) * (s / segs);
    const ax = Math.cos(theta) * clearR;
    const ay = Math.max(0, 0.20 + Math.sin(theta) * (clearR * 0.92));
    shape.lineTo(ax, ay);
  }
  shape.closePath();

  const g = new THREE.ExtrudeGeometry(shape, { depth: thick, bevelEnabled: false });
  g.translate(0, ARCH_SPRING, -thick * 0.5);
  g.rotateY(-angle);
  g.translate(mx, 0, mz);
  B.addGeometry('horseshoe arches', g);
}

const bayPts = [-COL, -1.4, 1.4, COL];
for (let i = 0; i < 3; i++) {
  addArchBay(bayPts[i], -COL, bayPts[i + 1], -COL);
  addArchBay(bayPts[i], COL, bayPts[i + 1], COL);
  addArchBay(-COL, bayPts[i], -COL, bayPts[i + 1]);
  addArchBay(COL, bayPts[i], COL, bayPts[i + 1]);
}

// Perimeter gallery ceiling soffits (above colonnade walkway, open courtyard center stays open to sky!)
B.addBox('cedar gallery beam', -OUTER, GAL_CEIL, -OUTER, OUTER, GAL_CEIL + 0.26, -COL + 0.22);
B.addBox('cedar gallery beam', -OUTER, GAL_CEIL, COL - 0.22, OUTER, GAL_CEIL + 0.26, OUTER);
B.addBox('cedar gallery beam', -OUTER, GAL_CEIL, -COL + 0.22, -COL + 0.22, GAL_CEIL + 0.26, COL - 0.22);
B.addBox('cedar gallery beam', COL - 0.22, GAL_CEIL, -COL + 0.22, OUTER, GAL_CEIL + 0.26, COL - 0.22);

// Carved cedar upper gallery balustrade railings & corner posts along +-4.2m
const BAL_Y0 = GAL_CEIL + 0.26, BAL_Y1 = GAL_CEIL + 1.12;
for (const side of [-COL, COL]) {
  B.addBox('cedar gallery beam', -COL, BAL_Y0, side - 0.12, COL, BAL_Y0 + 0.14, side + 0.12);
  B.addBox('cedar gallery beam', -COL, BAL_Y1 - 0.12, side - 0.14, COL, BAL_Y1, side + 0.14);
  B.addBox('cedar gallery beam', side - 0.12, BAL_Y0, -COL, side + 0.12, BAL_Y0 + 0.14, COL);
  B.addBox('cedar gallery beam', side - 0.14, BAL_Y1 - 0.12, -COL, side + 0.14, BAL_Y1, COL);
  // Decorative balustrade panel strips
  B.addBox('cedar gallery beam', -COL + 0.2, BAL_Y0 + 0.14, side - 0.06, COL - 0.2, BAL_Y1 - 0.12, side + 0.06);
  B.addBox('cedar gallery beam', side - 0.06, BAL_Y0 + 0.14, -COL + 0.2, side + 0.06, BAL_Y1 - 0.12, COL - 0.2);
}

// 6. Lower Gallery Zellige Dado (y = 0.24..1.78) + 7. Carved Stucco Frieze (1.78..2.38 & 5.75..6.20) + 8. Warm Tadelakt Upper Walls (2.38..6.85)
function addCourtyardWall(side) {
  const DADO_TOP = 1.78;
  const FRIEZE_TOP = 2.38;
  const UP_FRIEZE_BOT = 5.75;
  const UP_FRIEZE_TOP = 6.22;

  if (side === 'N' || side === 'S') {
    const zIn = side === 'N' ? -OUTER : OUTER - WALL_T;
    const zOut = side === 'N' ? -OUTER + WALL_T : OUTER;
    const zFace = side === 'N' ? zOut : zIn;
    const dir = side === 'N' ? 1 : -1;

    // Leave monumental central doorway recess (x in [-1.05, 1.05], y in [0.24, 3.25])
    B.addBox('zellige dado', -OUTER, GAL_Y, zIn, -1.05, DADO_TOP, zOut);
    B.addBox('zellige dado', 1.05, GAL_Y, zIn, OUTER, DADO_TOP, zOut);
    B.addBox('carved stucco frieze', -OUTER, DADO_TOP, zIn, -1.05, FRIEZE_TOP, zOut);
    B.addBox('carved stucco frieze', 1.05, DADO_TOP, zIn, OUTER, FRIEZE_TOP, zOut);
    B.addBox('tadelakt walls', -OUTER, FRIEZE_TOP, zIn, -1.05, UP_FRIEZE_BOT, zOut);
    B.addBox('tadelakt walls', 1.05, FRIEZE_TOP, zIn, OUTER, UP_FRIEZE_BOT, zOut);
    B.addBox('tadelakt walls', -1.05, 3.25, zIn, 1.05, UP_FRIEZE_BOT, zOut);
    B.addBox('carved stucco frieze', -OUTER, UP_FRIEZE_BOT, zIn, OUTER, UP_FRIEZE_TOP, zOut);
    B.addBox('tadelakt walls', -OUTER, UP_FRIEZE_TOP, zIn, OUTER, TOP_Y, zOut);

    // Monumental recessed Cedar Double Doors + sculpted limestone surround jambs
    const doorZ0 = side === 'N' ? zIn : zOut - 0.14;
    const doorZ1 = side === 'N' ? zIn + 0.14 : zOut;
    B.addBox('cedar doors', -1.05, GAL_Y, doorZ0, 1.05, 3.25, doorZ1);
    B.addBox('carved stucco frieze', -1.26, GAL_Y, zFace, -1.02, 3.45, zFace + dir * 0.14);
    B.addBox('carved stucco frieze', 1.02, GAL_Y, zFace, 1.26, 3.45, zFace + dir * 0.14);
    B.addBox('carved stucco frieze', -1.26, 3.25, zFace, 1.26, 3.55, zFace + dir * 0.16);

    // Upper-story decorative framed cedar shuttered windows (3 per wall)
    for (const wx of [-4.0, 0.0, 4.0]) {
      B.addBox('cedar doors', wx - 0.58, 4.35, zFace, wx + 0.58, 5.55, zFace + dir * 0.12);
      B.addBox('carved stucco frieze', wx - 0.72, 4.25, zFace, wx + 0.72, 4.38, zFace + dir * 0.16);
      B.addBox('carved stucco frieze', wx - 0.72, 5.52, zFace, wx + 0.72, 5.68, zFace + dir * 0.16);
    }
  } else {
    const xIn = side === 'W' ? -OUTER : OUTER - WALL_T;
    const xOut = side === 'W' ? -OUTER + WALL_T : OUTER;
    const xFace = side === 'W' ? xOut : xIn;
    const dir = side === 'W' ? 1 : -1;

    B.addBox('zellige dado', xIn, GAL_Y, -OUTER + WALL_T, xOut, DADO_TOP, OUTER - WALL_T);
    B.addBox('carved stucco frieze', xIn, DADO_TOP, -OUTER + WALL_T, xOut, FRIEZE_TOP, OUTER - WALL_T);
    B.addBox('tadelakt walls', xIn, FRIEZE_TOP, -OUTER + WALL_T, xOut, UP_FRIEZE_BOT, OUTER - WALL_T);
    B.addBox('carved stucco frieze', xIn, UP_FRIEZE_BOT, -OUTER + WALL_T, xOut, UP_FRIEZE_TOP, OUTER - WALL_T);
    B.addBox('tadelakt walls', xIn, UP_FRIEZE_TOP, -OUTER + WALL_T, xOut, TOP_Y, OUTER - WALL_T);

    // Recessed lower wall niches (2 per East/West gallery)
    for (const nz of [-2.4, 2.4]) {
      B.addBox('carved stucco frieze', xFace, 1.05, nz - 0.62, xFace + dir * 0.14, 2.55, nz - 0.48);
      B.addBox('carved stucco frieze', xFace, 1.05, nz + 0.48, xFace + dir * 0.14, 2.55, nz + 0.62);
      B.addBox('carved stucco frieze', xFace, 2.45, nz - 0.62, xFace + dir * 0.16, 2.68, nz + 0.62);
    }
    // Upper-story cedar shuttered windows (3 per wall)
    for (const wz of [-4.0, 0.0, 4.0]) {
      B.addBox('cedar doors', xFace, 4.35, wz - 0.58, xFace + dir * 0.12, 5.55, wz + 0.58);
      B.addBox('carved stucco frieze', xFace, 4.25, wz - 0.72, xFace + dir * 0.16, 4.38, wz + 0.72);
      B.addBox('carved stucco frieze', xFace, 5.52, wz - 0.72, xFace + dir * 0.16, 5.68, wz + 0.72);
    }
  }
}
for (const side of ['N', 'S', 'W', 'E']) addCourtyardWall(side);

// 9. Sloped Green-Glazed Moroccan Terracotta Roof Tile Parapet Eaves (`qarmoud`) seated flush on all 4 parapet walls
B.addSlopedPrism('terracotta parapet', -OUTER, OUTER, -OUTER, -OUTER + 1.05, TOP_Y + 0.18, TOP_Y - 0.16, 0.22, 'z');
B.addSlopedPrism('terracotta parapet', -OUTER, OUTER, OUTER, OUTER - 1.05, TOP_Y + 0.18, TOP_Y - 0.16, 0.22, 'z');
B.addSlopedPrism('terracotta parapet', -OUTER, -OUTER + 1.05, -OUTER, OUTER, TOP_Y + 0.18, TOP_Y - 0.16, 0.22, 'x');
B.addSlopedPrism('terracotta parapet', OUTER, OUTER - 1.05, -OUTER, OUTER, TOP_Y + 0.18, TOP_Y - 0.16, 0.22, 'x');

// 10. Courtyard Entry Steps & Built-In Carved Limestone Gallery Benches + Corner Stair Landing
// Steps leading from central courtyard (y=0) up to gallery (y=0.24) on all 4 center bays
B.addBox('alcove steps', -1.25, 0.0, -4.15, 1.25, 0.12, -3.72);
B.addBox('alcove steps', -1.25, 0.0, 3.72, 1.25, 0.12, 4.15);
B.addBox('alcove steps', -4.15, 0.0, -1.25, -3.72, 0.12, 1.25);
B.addBox('alcove steps', 3.72, 0.0, -1.25, 4.15, 0.12, 1.25);
// Built-in corner limestone benches inside the East & West arcades
B.addBox('alcove steps', -OUTER + WALL_T, GAL_Y, -0.95, -OUTER + WALL_T + 0.65, GAL_Y + 0.48, 0.95);
B.addBox('alcove steps', OUTER - WALL_T - 0.65, GAL_Y, -0.95, OUTER - WALL_T, GAL_Y + 0.48, 0.95);
// Corner stepped stair plinth in NW gallery alcove (creates authentic under-step reveal for AVM Co-Vis Cleanup!)
for (let s = 0; s < 4; s++) {
  const sy = GAL_Y + s * 0.22;
  B.addBox('alcove steps', -OUTER + WALL_T, GAL_Y, -OUTER + WALL_T + s * 0.34, -OUTER + WALL_T + 1.45, sy + 0.22, -OUTER + WALL_T + (s + 1) * 0.34);
}
B.addBox('alcove steps', -OUTER + WALL_T, GAL_Y, -OUTER + WALL_T + 1.36, -OUTER + WALL_T + 1.45, GAL_Y + 0.92, -OUTER + WALL_T + 2.35);

// Pack every coplanar face island across all 12 parts into [0, 1]^2 at a single uniform world scale (0.0% UV overlap!)
const partEntries = [...B.parts.entries()];
const islands = [];
for (const [, data] of partEntries) {
  const byKey = new Map();
  for (let t = 0; t < data.islandKeys.length; t++) {
    const key = data.islandKeys[t];
    let isl = byKey.get(key);
    if (!isl) {
      isl = { data, tris: [], minU: Infinity, maxU: -Infinity, minV: Infinity, maxV: -Infinity };
      byKey.set(key, isl);
    }
    isl.tris.push(t);
    for (let k = 0; k < 3; k++) {
      const u = data.uv[6 * t + 2 * k];
      const v = data.uv[6 * t + 2 * k + 1];
      if (u < isl.minU) isl.minU = u;
      if (u > isl.maxU) isl.maxU = u;
      if (v < isl.minV) isl.minV = v;
      if (v > isl.maxV) isl.maxV = v;
    }
  }
  for (const isl of byKey.values()) {
    isl.w = Math.max(0.02, isl.maxU - isl.minU);
    isl.h = Math.max(0.02, isl.maxV - isl.minV);
    islands.push(isl);
  }
}

// Sort tallest first and binary-search the largest uniform scale `s` that shelf-packs cleanly into [0.004, 0.996]^2
islands.sort((a, b) => b.h - a.h || b.w - a.w);
const GUTTER = 0.0025;
function tryPack(scale) {
  let x = 0.004, y = 0.004, shelfH = 0;
  const placements = [];
  for (const isl of islands) {
    const w = isl.w * scale;
    const h = isl.h * scale;
    if (w > 0.992 || h > 0.992) return null;
    if (x + w > 0.996) {
      x = 0.004;
      y += shelfH + GUTTER;
      shelfH = 0;
    }
    if (y + h > 0.996) return null;
    placements.push({ isl, u0: x, v0: y });
    x += w + GUTTER;
    if (h > shelfH) shelfH = h;
  }
  return placements;
}
let lo = 0.001, hi = 0.25, bestPack = null, bestScale = 0.001;
for (let iter = 0; iter < 28; iter++) {
  const mid = (lo + hi) * 0.5;
  const packed = tryPack(mid);
  if (packed) { bestPack = packed; bestScale = mid; lo = mid; }
  else hi = mid;
}
for (const { isl, u0, v0 } of bestPack) {
  for (const t of isl.tris) {
    for (let k = 0; k < 3; k++) {
      const idx = 6 * t + 2 * k;
      isl.data.uv[idx] = u0 + (isl.data.uv[idx] - isl.minU) * bestScale;
      isl.data.uv[idx + 1] = v0 + (isl.data.uv[idx + 1] - isl.minV) * bestScale;
    }
  }
}

// Assemble clean binary glTF 2.0 (.glb) with one named mesh/node per semantic part
const chunks = [];
let byteOffset = 0;
const bufferViews = [];
const accessors = [];
const meshes = [];
const nodes = [];

function pushFloatArray(arr, type) {
  const f32 = new Float32Array(arr);
  const buf = Buffer.from(f32.buffer);
  const padLen = (4 - (buf.length % 4)) % 4;
  const padded = padLen ? Buffer.concat([buf, Buffer.alloc(padLen)]) : buf;
  const bvIndex = bufferViews.length;
  bufferViews.push({ buffer: 0, byteOffset, byteLength: buf.length, target: 34962 });
  chunks.push(padded);
  byteOffset += padded.length;

  const comps = type === 'VEC3' ? 3 : 2;
  const count = arr.length / comps;
  const min = Array(comps).fill(Infinity);
  const max = Array(comps).fill(-Infinity);
  for (let i = 0; i < arr.length; i += comps) {
    for (let c = 0; c < comps; c++) {
      const v = arr[i + c];
      if (v < min[c]) min[c] = v;
      if (v > max[c]) max[c] = v;
    }
  }
  const accIndex = accessors.length;
  accessors.push({ bufferView: bvIndex, componentType: 5126, count, type, min, max });
  return accIndex;
}

let totalTris = 0;
for (const [name, data] of partEntries) {
  const posAcc = pushFloatArray(data.pos, 'VEC3');
  const nrmAcc = pushFloatArray(data.nrm, 'VEC3');
  const uvAcc = pushFloatArray(data.uv, 'VEC2');
  const meshIdx = meshes.length;
  meshes.push({
    name,
    primitives: [{ attributes: { POSITION: posAcc, NORMAL: nrmAcc, TEXCOORD_0: uvAcc }, material: 0, mode: 4 }],
  });
  nodes.push({ name, mesh: meshIdx });
  totalTris += data.pos.length / 9;
}

const binBuf = Buffer.concat(chunks);
const gltf = {
  asset: { version: '2.0', generator: 'potemkin3d/scripts/build_riad.mjs' },
  scene: 0,
  scenes: [{ name: 'Moroccan Riad Courtyard', nodes: nodes.map((_, i) => i) }],
  nodes,
  meshes,
  materials: [{ name: 'clay', pbrMetallicRoughness: { baseColorFactor: [0.76, 0.76, 0.76, 1], metallicFactor: 0, roughnessFactor: 0.9 } }],
  buffers: [{ byteLength: binBuf.length }],
  bufferViews,
  accessors,
};

let jsonBuf = Buffer.from(JSON.stringify(gltf), 'utf8');
const jsonPad = (4 - (jsonBuf.length % 4)) % 4;
if (jsonPad) jsonBuf = Buffer.concat([jsonBuf, Buffer.alloc(jsonPad, 0x20)]);
const binPad = (4 - (binBuf.length % 4)) % 4;
const binFinal = binPad ? Buffer.concat([binBuf, Buffer.alloc(binPad)]) : binBuf;

const totalLength = 12 + 8 + jsonBuf.length + 8 + binFinal.length;
const header = Buffer.alloc(12);
header.write('glTF', 0, 4, 'ascii');
header.writeUInt32LE(2, 4);
header.writeUInt32LE(totalLength, 8);

const jHdr = Buffer.alloc(8);
jHdr.writeUInt32LE(jsonBuf.length, 0);
jHdr.writeUInt32LE(0x4e4f534a, 4); // JSON

const bHdr = Buffer.alloc(8);
bHdr.writeUInt32LE(binFinal.length, 0);
bHdr.writeUInt32LE(0x004e4942, 4); // BIN

const glb = Buffer.concat([header, jHdr, jsonBuf, bHdr, binFinal]);
fs.writeFileSync(OUT_PATH, glb);
console.log(`Built ${OUT_PATH}: ${partEntries.length} named parts, ${totalTris} triangles, ${(glb.length / 1024).toFixed(1)} KB`);
