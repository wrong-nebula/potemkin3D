/* Potemkin3D — Synchronized 2x2 Hero Turnaround Wave 0 for discrete `--mode object` assets (#4). */
import * as THREE from 'three';
import { resizeRGBA } from './image';
import type { Level } from './scene';
import { lookAt, type ViewSpec } from './views';
import type { PromptContext } from '../providers/models';

/**
 * Place 4 balanced full-silhouette 3/4 turnaround corner cameras around an object's bounding box
 * (front-right, rear-right, rear-left, front-left at +18° elevation) framed at 1.14× bounding
 * radius so the complete asset silhouette fits inside every panel with zero cropping.
 */
export function heroTurnaroundViews(
  level: Pick<Level, 'bounds' | 'bvh'>,
  opts: { elevationDeg?: number; azimuthOffsetDeg?: number; distanceScale?: number; startId?: number } = {},
): ViewSpec[] {
  const centre = level.bounds.getCenter(new THREE.Vector3());
  const radius = Math.max(0.1, level.bounds.getSize(new THREE.Vector3()).length() * 0.5);
  const el = THREE.MathUtils.degToRad(opts.elevationDeg ?? 18);
  const az0 = opts.azimuthOffsetDeg ?? 35;
  const distScale = opts.distanceScale ?? 2.55;
  const startId = opts.startId ?? 0;

  const cosEl = Math.cos(el);
  const sinEl = Math.sin(el);
  const dir = new THREE.Vector3();
  const ray = new THREE.Ray();
  const out: ViewSpec[] = [];

  for (let i = 0; i < 4; i++) {
    const az = THREE.MathUtils.degToRad(az0 + i * 90);
    dir.set(Math.sin(az) * cosEl, sinEl, Math.cos(az) * cosEl).normalize();
    ray.origin.copy(centre).addScaledVector(dir, radius * 4);
    ray.direction.copy(dir).negate();
    const hit = level.bvh.raycastFirst(ray, THREE.DoubleSide, 0, radius * 4);
    const surfaceR = hit ? radius * 4 - hit.distance : radius;
    const d = Math.max(0.3, radius * distScale, surfaceR + Math.max(0.2, 0.55 * radius));
    const fov = Math.round(THREE.MathUtils.clamp(THREE.MathUtils.radToDeg(2 * Math.atan((1.14 * radius) / d)), 36, 58));
    const eye = centre.clone().addScaledVector(dir, d);
    out.push(lookAt(eye, centre, fov, startId + i));
  }
  return out;
}

/**
 * Pack 4 square RGBA8 renders (`srcSize × srcSize`) into a single `gridSize × gridSize` 2×2
 * turnaround contact sheet (`TL=0, TR=1, BL=2, BR=3`).
 */
export function packGrid2x2(
  panels: readonly [Uint8ClampedArray, Uint8ClampedArray, Uint8ClampedArray, Uint8ClampedArray],
  srcSize: number,
  gridSize = srcSize,
): Uint8ClampedArray {
  const half = Math.floor(gridSize / 2);
  const out = new Uint8ClampedArray(gridSize * gridSize * 4);
  for (let i = 0; i < out.length; i += 4) out[i + 3] = 255;

  const offsets: [number, number][] = [[0, 0], [half, 0], [0, half], [half, half]];
  for (let k = 0; k < 4; k++) {
    const tile = srcSize === half ? panels[k] : resizeRGBA(panels[k], srcSize, srcSize, half);
    const [ox, oy] = offsets[k];
    for (let y = 0; y < half; y++) {
      const srcOff = y * half * 4;
      const dstOff = ((oy + y) * gridSize + ox) * 4;
      out.set(tile.subarray(srcOff, srcOff + half * 4), dstOff);
    }
  }
  return out;
}

/**
 * Split a generated `gridSize × gridSize` 2×2 turnaround sheet back into 4 full-resolution
 * `outSize × outSize` RGBA8 panels (`TL=0, TR=1, BL=2, BR=3`). Applies an optional `trimPx`
 * inset along internal panel borders (replicated cleanly from the inside edge) so divider lines
 * never bleed onto outer pixels.
 */
export function splitGrid2x2(
  grid: Uint8ClampedArray,
  gridSize: number,
  outSize = gridSize,
  trimPx = 0,
): [Uint8ClampedArray, Uint8ClampedArray, Uint8ClampedArray, Uint8ClampedArray] {
  const half = Math.floor(gridSize / 2);
  const offsets: [number, number][] = [[0, 0], [half, 0], [0, half], [half, half]];
  const result: Uint8ClampedArray[] = [];

  for (let k = 0; k < 4; k++) {
    const [ox, oy] = offsets[k];
    const tile = new Uint8ClampedArray(half * half * 4);
    for (let y = 0; y < half; y++) {
      const cy = trimPx > 0 ? Math.min(half - 1 - trimPx, Math.max(trimPx, y)) : y;
      const srcRow = (oy + cy) * gridSize;
      const dstRow = y * half;
      for (let x = 0; x < half; x++) {
        const cx = trimPx > 0 ? Math.min(half - 1 - trimPx, Math.max(trimPx, x)) : x;
        const si = 4 * (srcRow + ox + cx);
        const di = 4 * (dstRow + x);
        tile[di] = grid[si];
        tile[di + 1] = grid[si + 1];
        tile[di + 2] = grid[si + 2];
        tile[di + 3] = 255;
      }
    }
    result.push(outSize === half ? tile : resizeRGBA(tile, half, half, outSize));
  }
  return result as [Uint8ClampedArray, Uint8ClampedArray, Uint8ClampedArray, Uint8ClampedArray];
}

/** Build a synchronized 2×2 four-corner hero turnaround prompt honoring `guide` and lighting. */
export function heroTurnaroundPrompt(c: Pick<PromptContext, 'look' | 'parts' | 'overcast' | 'guide' | 'diffuse'>): string {
  const surfaceKind = c.guide === 'semantic-ao'
    ? 'smooth color-coded 3D reference views (honor each color-coded material zone as its real physical material)'
    : 'untextured gray 3D reference views';
  const lightingClause = c.diffuse
    ? 'pure unlit surface colour (albedo) only: zero cast shadows, zero highlights, zero directional shading'
    : c.overcast
      ? 'soft, completely even overcast studio daylight with zero harsh directional cast shadows and neutral exposure'
      : 'clean, consistent studio daylight matching the reference shading';
  const partsClause = c.parts ? ` Visible asset parts: ${c.parts}.` : '';
  return (
    'STRICT 2x2 FOUR-VIEW 3D ASSET TURNAROUND RETEXTURING. Keep the exact 2x2 grid layout, exact 4 camera angles, ' +
    'exact silhouettes, exact panel borders, and exact pixel positions of all four panels unchanged — DO NOT merge ' +
    'panels, DO NOT rotate, zoom, crop, add, or remove any geometry. ' +
    `Transform these four ${surfaceKind} of ONE single object (${c.look}) into four cohesive, unedited documentary ` +
    `studio photographs taken in ${lightingClause}.${partsClause} ` +
    'Ensure 100% consistent material palette, weathering intensity, surface grain scale, and patina across all four ' +
    'angles so opposite sides match seamlessly. Preserve every color-coded material zone\'s exact distinct material hue ' +
    'across all four panels (never collapse warm bronze, brass, copper, or light bare-steel accents into the dark body color). ' +
    'Keep deep interior bores and recesses softly lit and legible (never crushed to pure black), ' +
    'and keep the plain uniform neutral studio background completely solid and empty.'
  );
}
