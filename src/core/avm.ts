/* Modified from Patch Trompe by the Potemkin contributors; see NOTICE and PROVENANCE.md. */
import * as THREE from 'three';
import type { MeshBVH } from 'three-mesh-bvh';
import { PAINTED } from './atlas';
import { paintability, type ViewFeatures } from './paintability';
import type { Level } from './scene';
import { lookAt, viewDirection, type ViewSpec } from './views';

/**
 * Techniques adapted from Meta/Oxford's AVM (arXiv:2611.23417) for Potemkin's 3D-grounded pipeline:
 *
 * 1. **Autoregressive Sequential Painting via 3D Reprojection** (`orderAutoregressiveViews`,
 *    `shouldUseSingleImageLock`, `cleanAutoregressiveReprojectionState`, `computeHeroToneStats`,
 *    `stabilizeAutoregressiveTone`):
 *    Prefills a high-centrality hero anchor view (`v0`), projects it onto the 3D mesh, and schedules subsequent views
 *    (or co-visible non-clashing rings when `maxParallel > 1`) in pose- and overlap-continuous order so every next view
 *    receives a speckle-cleaned, boundary-softened partially painted 3D mesh (painted pixels where seen, smooth clay
 *    where unseen) as a **single input image** (`image_urls.length === 1`), preserving FLUX 3 Klein's 0.98–0.99 IoU
 *    pixel lock while suppressing multi-hop autoregressive exposure/tint drift relative to `v0`.
 *
 * 2. **Pose-Ranked Co-Visibility Cleanup Pass** (`findUnpaintedGrazingTargets`, `buildCleanupCandidates`,
 *    `scoreCleanupCandidate`):
 *    Borrows AVM's pose-based context retrieval (fused with actual UV-cell co-visibility) to automatically pick 1–2
 *    extra head-on camera views targeting the largest remaining unpainted or grazing-angle surfaces (under stair
 *    landings, recessed reveals, soffits), raising `paintedSurfacePct` and eliminating grazing smears without blindly
 *    adding fixed cameras when the scene is already cleanly covered.
 */

export interface ViewCellSet {
  cells: Int32Array;
  q: Float32Array;
}

export interface AutoregressiveOrderOptions {
  grid: number;
  aerial?: boolean[];
  existing?: Float32Array;
  maxParallel?: number;
  /** Minimum already-painted overlap share preferred for a follow-up view / wave ring (default `0.15`). */
  minContext?: number;
  /** Ideal painted-anchor share in the 3D reprojected input render (default `0.35`, smooth band ~0.18..0.58). */
  idealContext?: number;
  /** Scene bounding-box diagonal in metres, used to normalise camera baseline distance. */
  sceneDiag?: number;
}

export interface AutoregressiveAnchorLink {
  /** Candidate index in `specs`/`lists`. */
  viewIndex: number;
  /** Best co-visible already-painted anchor index (`null` for the hero prefill view `v0`). */
  parentIndex: number | null;
  /** Share of this view's visible surface already painted on the 3D mesh when its turn arrives (`0..1`). */
  contextShare: number;
  /** Pose affinity to `parentIndex` (`1` for hero). */
  poseAffinity: number;
}

export interface AutoregressiveChainStats {
  heroIndex: number;
  meanContextShare: number;
  minContextShare: number;
  anchoredViews: number;
  ringCount: number;
  /** Candidate indices whose 3D-reprojected context fell below `minContext * 0.5` (weak chain links). */
  weakLinks: number[];
  /** Number of weak-link swaps performed by `bridgeWeakAutoregressiveLinks` at zero extra view cost. */
  bridgeSwaps?: number;
  /** Explicit autoregressive anchor provenance tree (`v0 -> v1, v4, v6 -> rear`). */
  anchorLinks: AutoregressiveAnchorLink[];
}

export interface AutoregressiveSchedule {
  /** Indices into `specs`/`lists` in autoregressive paint order (hero `v0` first, then co-visible propagation). */
  order: number[];
  /** Indices into `order`; Wave 0 is always `[0]` (prefill hero alone) unless pre-existing paint covers the mesh. */
  waves: number[][];
  stats: AutoregressiveChainStats;
}

/** Smooth [0, 1] preference peaking around `ideal` painted-context share (enough 3D anchor without 95% redundancy). */
export function contextAnchorBand(contextShare: number, ideal = 0.35): number {
  const c = Math.max(0, Math.min(1, contextShare));
  if (c <= 1e-4) return 0;
  if (c <= ideal) {
    const t = c / Math.max(1e-4, ideal);
    return t * (2 - t);
  }
  const over = (c - ideal) / Math.max(1e-4, 1 - ideal);
  return Math.max(0.2, 1 - 0.75 * over * over);
}

/**
 * Co-visibility bridge multiplier used during greedy view selection when `autoregressive` is enabled:
 * gently favors candidates that both add fresh surface AND share a healthy 3D-reprojection bridge (~20–45% overlap)
 * with already-selected views, preventing disconnected bridge gaps in the autoregressive chain.
 */
export function autoregressiveBridgeMultiplier(overlapShare: number, ideal = 0.35, bonus = 0.28): number {
  return 1 + bonus * contextAnchorBand(overlapShare, ideal);
}

/**
 * Post-selection spanning-bridge refinement for autoregressive chains:
 * inspects any weak link in `chosen` whose overlap with the remaining chosen views falls below `minContext`, and
 * swaps it (at zero extra view cost) with an unused candidate from `lists` that preserves `>= minRetention` of its
 * unique surface cells while bridging cleanly into the 3D-reprojected anchor set.
 */
export function bridgeWeakAutoregressiveLinks(
  lists: ViewCellSet[],
  specs: ViewSpec[],
  chosen: number[],
  opts: {
    grid: number;
    aerial?: boolean[];
    existing?: Float32Array;
    minContext?: number;
    minRetention?: number;
    maxSwaps?: number;
  },
): { chosen: number[]; swaps: number } {
  if (chosen.length < 2 || lists.length <= chosen.length) return { chosen: [...chosen], swaps: 0 };
  const G2 = opts.grid * opts.grid;
  const minContext = opts.minContext ?? 0.15;
  const minRetention = opts.minRetention ?? 0.78;
  const maxSwaps = opts.maxSwaps ?? Math.min(4, chosen.length);
  const out = [...chosen];
  const inChosen = new Uint8Array(lists.length);
  for (const k of out) inChosen[k] = 1;

  // Track how many chosen views cover each UV cell
  const hitCount = new Uint16Array(G2);
  if (opts.existing) for (let c = 0; c < G2; c++) if (opts.existing[c] > 0) hitCount[c] = 1;
  for (const k of out) {
    const cells = lists[k].cells;
    for (let i = 0; i < cells.length; i++) hitCount[cells[i]]++;
  }

  const removeFromHits = (k: number) => {
    const cells = lists[k].cells;
    for (let i = 0; i < cells.length; i++) if (hitCount[cells[i]] > 0) hitCount[cells[i]]--;
  };
  const addToHits = (k: number) => {
    const cells = lists[k].cells;
    for (let i = 0; i < cells.length; i++) hitCount[cells[i]]++;
  };

  let swaps = 0;
  for (let pass = 0; pass < maxSwaps; pass++) {
    // Find the weakest non-aerial link in `out`
    let weakIdx = -1;
    let weakOv = minContext;
    for (let idx = 1; idx < out.length; idx++) {
      const k = out[idx];
      if (opts.aerial?.[k]) continue;
      const cells = lists[k].cells;
      if (!cells.length) continue;
      let shared = 0;
      for (let i = 0; i < cells.length; i++) if (hitCount[cells[i]] >= 2) shared++;
      const ov = shared / cells.length;
      if (ov < weakOv) {
        weakOv = ov;
        weakIdx = idx;
      }
    }
    if (weakIdx < 0) break;

    const oldK = out[weakIdx];
    removeFromHits(oldK);

    // Mark cells that ONLY `oldK` covered (its unique surface contribution)
    const oldCells = lists[oldK].cells;
    const uniqueMask = new Uint8Array(G2);
    let uniqueCount = 0;
    for (let i = 0; i < oldCells.length; i++) {
      const c = oldCells[i];
      if (hitCount[c] === 0) {
        uniqueMask[c] = 1;
        uniqueCount++;
      }
    }

    let bestCand = -1;
    let bestScore = -1;
    const minNeededOv = Math.max(minContext, weakOv + 0.08);
    const sceneDiag = estimateSceneDiag(specs, out);
    for (let cand = 0; cand < lists.length; cand++) {
      if (inChosen[cand] || opts.aerial?.[cand]) continue;
      const cells = lists[cand].cells;
      if (cells.length < 16) continue;
      let ov = 0, retained = 0, bonusFresh = 0;
      for (let i = 0; i < cells.length; i++) {
        const c = cells[i];
        if (hitCount[c] > 0) ov++;
        else if (uniqueMask[c]) retained++;
        else bonusFresh++;
      }
      const ovShare = ov / cells.length;
      if (ovShare < minNeededOv) continue;
      const retention = uniqueCount > 0 ? (retained + 0.65 * bonusFresh) / uniqueCount : 1;
      if (retention < minRetention) continue;
      // Prefer bridge candidates that are also pose-continuous with at least one existing anchor
      let bestPoseAff = 0;
      for (let j = 0; j < out.length; j++) {
        if (j === weakIdx) continue;
        const aff = cameraPoseAffinity(specs[cand], specs[out[j]], sceneDiag);
        if (aff > bestPoseAff) bestPoseAff = aff;
      }
      const score = retention * (0.45 + 0.35 * contextAnchorBand(ovShare, 0.32) + 0.20 * bestPoseAff);
      if (score > bestScore) {
        bestScore = score;
        bestCand = cand;
      }
    }

    if (bestCand >= 0) {
      inChosen[oldK] = 0;
      inChosen[bestCand] = 1;
      out[weakIdx] = bestCand;
      addToHits(bestCand);
      swaps++;
    } else {
      addToHits(oldK);
      break;
    }
  }

  return { chosen: out, swaps };
}

/**
 * AVM-style camera pose similarity in `[0, 1]` between two views: combines baseline proximity (gated by directional /
 * convergence agreement so back-to-back cameras score near zero), viewing direction alignment, and frustum ray
 * convergence.
 */
export function cameraPoseAffinity(a: Pick<ViewSpec, 'position' | 'yaw' | 'pitch' | 'fov'>, b: Pick<ViewSpec, 'position' | 'yaw' | 'pitch' | 'fov'>,
  sceneDiag = 20): number {
  const scale = Math.max(1, sceneDiag * 0.35);
  const dx = b.position[0] - a.position[0];
  const dy = b.position[1] - a.position[1];
  const dz = b.position[2] - a.position[2];
  const dist = Math.hypot(dx, dy, dz);
  const posSim = Math.exp(-dist / scale);

  const da = viewDirection(a);
  const db = viewDirection(b);
  const dirDot = da.dot(db);
  const dirSim = 0.5 + 0.5 * THREE.MathUtils.clamp(dirDot, -1, 1);

  const lookDist = Math.max(1.5, Math.min(8, sceneDiag * 0.22));
  const taX = a.position[0] + da.x * lookDist, taY = a.position[1] + da.y * lookDist, taZ = a.position[2] + da.z * lookDist;
  const tbX = b.position[0] + db.x * lookDist, tbY = b.position[1] + db.y * lookDist, tbZ = b.position[2] + db.z * lookDist;
  const targetSep = Math.hypot(tbX - taX, tbY - taY, tbZ - taZ);
  const convSim = Math.exp(-targetSep / (scale * 1.15));

  const viewGate = Math.max(dirSim, convSim);
  return THREE.MathUtils.clamp((0.40 * posSim * (0.2 + 0.8 * viewGate)) + 0.35 * dirSim + 0.25 * convSim, 0, 1);
}

/**
 * AVM pose-based context retrieval: rank already-painted anchor views by pose affinity to `target`, optionally
 * rejecting/down-weighting anchors blocked from `targetFocus` by a wall in `bvh` and fusing with actual UV-cell
 * co-visibility overlap when available.
 */
export function rankAnchorViewsByPose<T extends { spec: ViewSpec; cells?: Int32Array }>(
  target: Pick<ViewSpec, 'position' | 'yaw' | 'pitch' | 'fov'>,
  anchors: T[],
  max: number,
  sceneDiag = 20,
  opts: { targetFocus?: [number, number, number]; bvh?: MeshBVH; targetCells?: Uint8Array } = {},
): { view: T; affinity: number }[] {
  if (!anchors.length || max <= 0) return [];
  const p = opts.targetFocus ? new THREE.Vector3(...opts.targetFocus) : null;
  const ray = new THREE.Ray();
  const origin = new THREE.Vector3();
  const scored: { view: T; affinity: number }[] = [];

  for (const view of anchors) {
    let aff = cameraPoseAffinity(target, view.spec, sceneDiag);

    // Fuse with true geometric UV-cell co-visibility when both target and anchor cell sets are available
    if (opts.targetCells && view.cells && view.cells.length > 0) {
      let shared = 0;
      for (let i = 0; i < view.cells.length; i++) {
        if (opts.targetCells[view.cells[i]]) shared++;
      }
      const cellCoVis = Math.min(1, shared / Math.max(1, Math.min(view.cells.length, 64)));
      aff = 0.65 * aff + 0.35 * cellCoVis;
    }

    if (p && opts.bvh) {
      origin.set(...view.spec.position);
      const d = origin.distanceTo(p);
      if (d > 0.25) {
        ray.origin.copy(origin);
        ray.direction.copy(p).sub(origin).divideScalar(d);
        const hit = opts.bvh.raycastFirst(ray, THREE.DoubleSide);
        if (hit && hit.distance < d - Math.max(0.35, 0.08 * d)) {
          aff *= 0.2;
        }
      }
    }
    scored.push({ view, affinity: aff });
  }
  return scored.sort((a, b) => b.affinity - a.affinity).slice(0, max);
}

/**
 * Decide whether a view should enforce strict single-image pixel lock (`image_urls.length === 1`):
 * once earlier views have been projected onto the 3D mesh (`knownShare >= minKnown`), the single partially-painted
 * render carries the exact pixel-locked visual context, so extra reference/swatch/style images are omitted.
 */
export function shouldUseSingleImageLock(opts: {
  singleImageLock?: boolean;
  isFirst: boolean;
  knownShare: number;
  minKnown?: number;
}): boolean {
  if (!opts.singleImageLock) return false;
  if (opts.isFirst) return false;
  return opts.knownShare >= (opts.minKnown ?? 0.08);
}

/**
 * Clean the 3D-reprojected single input image before sending it to a pixel-locked editor (e.g., FLUX 3 Klein):
 * 1. Prunes isolated 1–2 px painted speckles and shallow grazing-angle boundary fringes (`cos < minBoundaryCos`)
 *    back to smooth clay (and marks them unknown in `cleanedKnown`) so the model never propagates jagged grazing
 *    smears or invents seam lines along view cuts.
 * 2. Softly anti-aliases the 1-px painted↔clay transition on the sent image (`sentState`) while keeping the caller's
 *    original `state` untouched for exact `featherComposite` pixel preservation.
 */
export function cleanAutoregressiveReprojectionState(
  state: Uint8ClampedArray,
  clay: Uint8ClampedArray,
  known: Uint8Array,
  geometry: Uint8Array,
  cos: Float32Array,
  w: number,
  h: number,
  opts: { minBoundaryCos?: number; softenBoundary?: boolean; depth?: Float32Array; depthJump?: number; minDepthStep?: number; nrm?: Float32Array } = {},
): { sentState: Uint8ClampedArray; cleanedKnown: Uint8Array; prunedPixels: number } {
  const minBoundaryCos = opts.minBoundaryCos ?? 0.16;
  const soften = opts.softenBoundary !== false;
  const depth = opts.depth;
  const nrm = opts.nrm;
  const depthJump = opts.depthJump ?? 0.08;
  const minDepthStep = opts.minDepthStep ?? 0.15;
  const partStep = Math.min(0.008, minDepthStep * 0.4);
  const n = w * h;
  const cleanedKnown = new Uint8Array(known);
  let prunedPixels = 0;

  // Pass 1: prune isolated 1-px speckles (< 5/9 known 3×3 neighborhood), shallow grazing boundary fringes
  // (< 8/9 known & cos < minBoundaryCos), and depth-discontinuity or cross-part silhouette bleed pixels next to unpainted regions.
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (!known[i] || !geometry[i]) continue;
      let nb = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const row = (y + dy) * w + x;
        nb += known[row - 1] + known[row] + known[row + 1];
      }
      let silhouetteBleed = false;
      if (depth && nb < 9) {
        const d0 = depth[i];
        const thr = Math.max(minDepthStep, d0 * depthJump);
        const pid = nrm && nrm[4 * i + 3] >= 0.5 ? Math.round(nrm[4 * i + 3]) - 1 : -1;
        const nx0 = nrm ? nrm[4 * i] : 0, ny0 = nrm ? nrm[4 * i + 1] : 0, nz0 = nrm ? nrm[4 * i + 2] : 0;
        for (const j of [i - 1, i + 1, i - w, i + w]) {
          const dj = depth[j];
          if (Math.abs(dj - d0) > thr) {
            silhouetteBleed = true;
            break;
          }
          if (nrm && nrm[4 * j + 3] >= 0.5 && Math.abs(dj - d0) > partStep) {
            const otherPid = Math.round(nrm[4 * j + 3]) - 1;
            const dot = nx0 * nrm[4 * j] + ny0 * nrm[4 * j + 1] + nz0 * nrm[4 * j + 2];
            const samePartStep = Math.min(0.012, Math.max(0.009, minDepthStep * 0.55));
            if ((pid >= 0 && otherPid !== pid) || (Math.abs(dj - d0) > samePartStep && dot < 0.30)) {
              silhouetteBleed = true;
              break;
            }
          }
        }
      }
      if (nb < 5 || silhouetteBleed || (nb < 8 && cos[i] < minBoundaryCos)) {
        cleanedKnown[i] = 0;
        prunedPixels++;
      }
    }
  }

  const sentState = new Uint8ClampedArray(state);
  if (prunedPixels > 0) {
    for (let i = 0; i < n; i++) {
      if (known[i] && !cleanedKnown[i]) {
        const o = 4 * i;
        sentState[o] = clay[o];
        sentState[o + 1] = clay[o + 1];
        sentState[o + 2] = clay[o + 2];
        sentState[o + 3] = 255;
      }
    }
  }

  // Pass 2: 1-px anti-aliased blend right at the painted↔clay rim so staircase UV edges don't trigger fake seams
  if (soften) {
    const base = new Uint8ClampedArray(sentState);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        if (!geometry[i] || !cleanedKnown[i]) continue;
        const unknownNb =
          (geometry[i - 1] && !cleanedKnown[i - 1] ? 1 : 0) +
          (geometry[i + 1] && !cleanedKnown[i + 1] ? 1 : 0) +
          (geometry[i - w] && !cleanedKnown[i - w] ? 1 : 0) +
          (geometry[i + w] && !cleanedKnown[i + w] ? 1 : 0);
        if (unknownNb === 0) continue;
        // Blend rim pixel 20% toward local clay+paint average to soften binary staircase without blurring interior paint
        const blend = Math.min(0.28, 0.10 * unknownNb);
        const o = 4 * i;
        sentState[o] = Math.round(base[o] * (1 - blend) + clay[o] * blend);
        sentState[o + 1] = Math.round(base[o + 1] * (1 - blend) + clay[o + 1] * blend);
        sentState[o + 2] = Math.round(base[o + 2] * (1 - blend) + clay[o + 2] * blend);
      }
    }
  }

  return { sentState, cleanedKnown, prunedPixels };
}

export interface HeroToneStats {
  /** Mean perceived luminance (0..255) over painted geometry pixels of the hero view `v0`. */
  meanL: number;
  /** Standard deviation of luminance over painted geometry pixels of `v0`. */
  stdL: number;
  /** Mean opponent red-green (`R - G`) chroma of `v0`. */
  meanRG: number;
  /** Mean opponent yellow-blue (`0.5*(R+G) - B`) chroma of `v0`. */
  meanYB: number;
  samples: number;
}

/** Compute robust global exposure & tint anchor statistics from a view's painted geometry pixels (used on hero `v0`). */
export function computeHeroToneStats(rgba: Uint8ClampedArray, mask: Uint8Array): HeroToneStats {
  let sumL = 0, sumL2 = 0, sumRG = 0, sumYB = 0, n = 0;
  // Stride by 2 pixels when large for instant O(N/4) statistics
  const stride = mask.length > 65536 ? 2 : 1;
  for (let i = 0; i < mask.length; i += stride) {
    if (!mask[i]) continue;
    const o = 4 * i;
    const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2];
    const l = 0.299 * r + 0.587 * g + 0.114 * b;
    sumL += l;
    sumL2 += l * l;
    sumRG += r - g;
    sumYB += 0.5 * (r + g) - b;
    n++;
  }
  if (n === 0) return { meanL: 128, stdL: 32, meanRG: 0, meanYB: 0, samples: 0 };
  const meanL = sumL / n;
  const stdL = Math.sqrt(Math.max(1, sumL2 / n - meanL * meanL));
  return { meanL, stdL, meanRG: sumRG / n, meanYB: sumYB / n, samples: n };
}

/**
 * Suppress multi-hop autoregressive exposure/tint drift on follow-up views (`v1 .. v_k`) by measuring global drift
 * against the hero prefill anchor `v0` and applying a gently damped, tightly clamped shift strictly on newly painted
 * (`unknown`) pixels — keeping rear walls consistent with `v0` without washing out genuine per-part colour variation.
 */
export function stabilizeAutoregressiveTone(
  img: Uint8ClampedArray,
  unknown: Uint8Array,
  hero: HeroToneStats,
  opts: { strength?: number; maxShift?: number; deadband?: number } = {},
): { rgba: Uint8ClampedArray; driftLuma: number; driftChroma: number; appliedShiftL: number } {
  const cur = computeHeroToneStats(img, unknown);
  if (hero.samples < 64 || cur.samples < 64) {
    return { rgba: img, driftLuma: 0, driftChroma: 0, appliedShiftL: 0 };
  }

  const strength = opts.strength ?? 0.35;
  const maxShift = opts.maxShift ?? 10;
  const deadband = opts.deadband ?? 4;

  const rawDL = hero.meanL - cur.meanL;
  const rawDRG = hero.meanRG - cur.meanRG;
  const rawDYB = hero.meanYB - cur.meanYB;
  const driftLuma = +(-rawDL).toFixed(2);
  const driftChroma = +Math.hypot(rawDRG, rawDYB).toFixed(2);

  const damp = (delta: number, cap: number) => {
    if (Math.abs(delta) <= deadband) return 0;
    const excess = Math.sign(delta) * (Math.abs(delta) - deadband);
    return THREE.MathUtils.clamp(excess * strength, -cap, cap);
  };

  const dL = damp(rawDL, maxShift);
  const dRG = damp(rawDRG, maxShift * 0.55);
  const dYB = damp(rawDYB, maxShift * 0.55);

  if (Math.abs(dL) < 0.25 && Math.abs(dRG) < 0.25 && Math.abs(dYB) < 0.25) {
    return { rgba: img, driftLuma, driftChroma, appliedShiftL: 0 };
  }

  // Invert opponent shift back into bounded RGB offsets:
  // dL = 0.299 dR + 0.587 dG + 0.114 dB; dRG = dR - dG; dYB = 0.5(dR + dG) - dB
  const dB = dL - 0.886 * dYB + 0.144 * dRG;
  const dAvgRG = dB + dYB;
  const dR = dAvgRG + 0.5 * dRG;
  const dG = dAvgRG - 0.5 * dRG;

  const out = new Uint8ClampedArray(img);
  for (let i = 0; i < unknown.length; i++) {
    if (!unknown[i]) continue;
    const o = 4 * i;
    out[o] = Math.max(0, Math.min(255, Math.round(out[o] + dR)));
    out[o + 1] = Math.max(0, Math.min(255, Math.round(out[o + 1] + dG)));
    out[o + 2] = Math.max(0, Math.min(255, Math.round(out[o + 2] + dB)));
  }

  return { rgba: out, driftLuma, driftChroma, appliedShiftL: +dL.toFixed(2) };
}

/**
 * Per-part & surface-orientation tone anchor bank so walls align with hero wall tones, floors with hero floor tones,
 * and roofs/trim with their own material family rather than pulling warm walls toward dark paving.
 */
export interface HeroToneBank {
  global: HeroToneStats;
  /** Keyed by orientation bucket (`0 = up/floor`, `1 = wall`, `2 = down/ceiling`). */
  byOrient: Map<number, HeroToneStats>;
  /** Keyed by semantic `partId` across all orientations (takes priority over generic `byOrient` for newly seen faces of a part). */
  byPart?: Map<number, HeroToneStats>;
  /** Keyed by `(partId << 2) | orient`. */
  byPartOrient: Map<number, HeroToneStats>;
}

/** Encode per-pixel part label + surface normal Y into a compact bucket key (`(partId << 2) | orient`). */
export function buildPartOrientBuckets(nrm: Float32Array, count: number): Uint16Array {
  const out = new Uint16Array(count);
  for (let i = 0; i < count; i++) {
    const a = nrm[4 * i + 3];
    if (a < 0.5) continue;
    const ny = nrm[4 * i + 1];
    const orient = ny > 0.6 ? 0 : ny < -0.6 ? 2 : 1;
    const part = Math.max(0, Math.min(16380, Math.round(a) - 1));
    out[i] = (part << 2) | orient;
  }
  return out;
}

function mergeToneStats(prev: HeroToneStats | undefined, next: HeroToneStats, alpha = 0.25): HeroToneStats {
  if (!prev || prev.samples < 32) return next;
  if (next.samples < 32) return prev;
  return {
    meanL: prev.meanL * (1 - alpha) + next.meanL * alpha,
    stdL: prev.stdL * (1 - alpha) + next.stdL * alpha,
    meanRG: prev.meanRG * (1 - alpha) + next.meanRG * alpha,
    meanYB: prev.meanYB * (1 - alpha) + next.meanYB * alpha,
    samples: prev.samples + next.samples,
  };
}

/** Populate or exponentially update a `HeroToneBank` from a painted view's pixels and `partBuckets`. */
export function updateHeroToneBank(
  bank: HeroToneBank | undefined,
  rgba: Uint8ClampedArray,
  mask: Uint8Array,
  partBuckets: Uint16Array,
): HeroToneBank {
  const globalNow = computeHeroToneStats(rgba, mask);
  const out: HeroToneBank = bank ?? {
    global: globalNow,
    byOrient: new Map(),
    byPart: new Map(),
    byPartOrient: new Map(),
  };
  if (!out.byPart) out.byPart = new Map();
  if (bank) out.global = mergeToneStats(bank.global, globalNow, 0.15);

  const orientAcc = new Map<number, { sumL: number; sumL2: number; sumRG: number; sumYB: number; n: number }>();
  const partOnlyAcc = new Map<number, { sumL: number; sumL2: number; sumRG: number; sumYB: number; n: number }>();
  const partAcc = new Map<number, { sumL: number; sumL2: number; sumRG: number; sumYB: number; n: number }>();
  const stride = mask.length > 65536 ? 2 : 1;

  for (let i = 0; i < mask.length; i += stride) {
    if (!mask[i]) continue;
    const o = 4 * i;
    const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2];
    const l = 0.299 * r + 0.587 * g + 0.114 * b;
    const rg = r - g;
    const yb = 0.5 * (r + g) - b;
    const key = partBuckets[i];
    const orient = key & 3;
    const partId = key >> 2;

    let oa = orientAcc.get(orient);
    if (!oa) { oa = { sumL: 0, sumL2: 0, sumRG: 0, sumYB: 0, n: 0 }; orientAcc.set(orient, oa); }
    oa.sumL += l; oa.sumL2 += l * l; oa.sumRG += rg; oa.sumYB += yb; oa.n++;

    let po = partOnlyAcc.get(partId);
    if (!po) { po = { sumL: 0, sumL2: 0, sumRG: 0, sumYB: 0, n: 0 }; partOnlyAcc.set(partId, po); }
    po.sumL += l; po.sumL2 += l * l; po.sumRG += rg; po.sumYB += yb; po.n++;

    let pa = partAcc.get(key);
    if (!pa) { pa = { sumL: 0, sumL2: 0, sumRG: 0, sumYB: 0, n: 0 }; partAcc.set(key, pa); }
    pa.sumL += l; pa.sumL2 += l * l; pa.sumRG += rg; pa.sumYB += yb; pa.n++;
  }

  const toStats = (a: { sumL: number; sumL2: number; sumRG: number; sumYB: number; n: number }): HeroToneStats => {
    const meanL = a.sumL / a.n;
    return {
      meanL,
      stdL: Math.sqrt(Math.max(1, a.sumL2 / a.n - meanL * meanL)),
      meanRG: a.sumRG / a.n,
      meanYB: a.sumYB / a.n,
      samples: a.n,
    };
  };

  for (const [k, acc] of orientAcc) {
    if (acc.n >= 48) out.byOrient.set(k, mergeToneStats(out.byOrient.get(k), toStats(acc), 0.2));
  }
  for (const [k, acc] of partOnlyAcc) {
    if (acc.n >= 48) out.byPart.set(k, mergeToneStats(out.byPart.get(k), toStats(acc), 0.25));
  }
  for (const [k, acc] of partAcc) {
    if (acc.n >= 48) out.byPartOrient.set(k, mergeToneStats(out.byPartOrient.get(k), toStats(acc), 0.25));
  }
  return out;
}

/**
 * Stabilize newly painted pixels (`unknown`) per semantic `(part, orientation)` bucket against `HeroToneBank`
 * (falling back to orientation anchor -> global hero anchor) so warm walls align strictly with hero walls and
 * floors align strictly with hero floors.
 */
export function stabilizeAutoregressiveToneByPart(
  img: Uint8ClampedArray,
  unknown: Uint8Array,
  partBuckets: Uint16Array,
  bank: HeroToneBank,
  opts: { strength?: number; maxShift?: number; deadband?: number } = {},
): { rgba: Uint8ClampedArray; driftLuma: number; bucketsAdjusted: number } {
  const strength = opts.strength ?? 0.35;
  const maxShift = opts.maxShift ?? 10;
  const deadband = opts.deadband ?? 4;

  // Gather per-bucket means over `unknown`
  const accMap = new Map<number, { sumL: number; sumRG: number; sumYB: number; n: number }>();
  const stride = unknown.length > 65536 ? 2 : 1;
  for (let i = 0; i < unknown.length; i += stride) {
    if (!unknown[i]) continue;
    const o = 4 * i;
    const r = img[o], g = img[o + 1], b = img[o + 2];
    const key = partBuckets[i];
    let acc = accMap.get(key);
    if (!acc) { acc = { sumL: 0, sumRG: 0, sumYB: 0, n: 0 }; accMap.set(key, acc); }
    acc.sumL += 0.299 * r + 0.587 * g + 0.114 * b;
    acc.sumRG += r - g;
    acc.sumYB += 0.5 * (r + g) - b;
    acc.n++;
  }

  const damp = (delta: number, cap: number) => {
    if (Math.abs(delta) <= deadband) return 0;
    const excess = Math.sign(delta) * (Math.abs(delta) - deadband);
    return THREE.MathUtils.clamp(excess * strength, -cap, cap);
  };

  const shifts = new Map<number, [number, number, number]>();
  let weightedDrift = 0, totalN = 0;

  for (const [key, acc] of accMap) {
    if (acc.n < 32) continue;
    // Prefer exact (part, orient), then same semantic part from other angles (so an upward-facing bronze handwheel
    // stays bronze instead of pulling toward a dark teal valve body top!), then generic orientation, then global.
    const anchor = bank.byPartOrient.get(key) ?? bank.byPart?.get(key >> 2) ?? bank.byOrient.get(key & 3) ?? bank.global;
    if (anchor.samples < 48) continue;
    const curL = acc.sumL / acc.n;
    const curRG = acc.sumRG / acc.n;
    const curYB = acc.sumYB / acc.n;
    const rawDL = anchor.meanL - curL;
    weightedDrift += (-rawDL) * acc.n;
    totalN += acc.n;

    const dL = damp(rawDL, maxShift);
    const dRG = damp(anchor.meanRG - curRG, maxShift * 0.55);
    const dYB = damp(anchor.meanYB - curYB, maxShift * 0.55);
    if (Math.abs(dL) < 0.25 && Math.abs(dRG) < 0.25 && Math.abs(dYB) < 0.25) continue;

    const dB = dL - 0.886 * dYB + 0.144 * dRG;
    const dAvgRG = dB + dYB;
    shifts.set(key, [dAvgRG + 0.5 * dRG, dAvgRG - 0.5 * dRG, dB]);
  }

  const driftLuma = totalN > 0 ? +(weightedDrift / totalN).toFixed(2) : 0;
  if (shifts.size === 0) return { rgba: img, driftLuma, bucketsAdjusted: 0 };

  const out = new Uint8ClampedArray(img);
  for (let i = 0; i < unknown.length; i++) {
    if (!unknown[i]) continue;
    const sh = shifts.get(partBuckets[i]);
    if (!sh) continue;
    const o = 4 * i;
    out[o] = Math.max(0, Math.min(255, Math.round(out[o] + sh[0])));
    out[o + 1] = Math.max(0, Math.min(255, Math.round(out[o + 1] + sh[1])));
    out[o + 2] = Math.max(0, Math.min(255, Math.round(out[o + 2] + sh[2])));
  }
  return { rgba: out, driftLuma, bucketsAdjusted: shifts.size };
}

function estimateSceneDiag(specs: ViewSpec[], chosen: number[]): number {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const k of chosen) {
    const [x, y, z] = specs[k].position;
    if (x < minX) minX = x; if (y < minY) minY = y; if (z < minZ) minZ = z;
    if (x > maxX) maxX = x; if (y > maxY) maxY = y; if (z > maxZ) maxZ = z;
  }
  const d = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ);
  return Number.isFinite(d) && d > 1 ? d * 1.4 : 20;
}

/**
 * Autoregressive Prefill → Next-View Ordering & Co-Visible Wave-Ring Scheduler.
 *
 * 1. Picks the hero prefill anchor `v0` maximising primary coverage AND co-visibility overlap with sibling views.
 * 2. Orders `v1 .. v_{n-1}` so each view sits in the sweet spot of 3D reprojected context (`contextAnchorBand`) and
 *    pose proximity (`cameraPoseAffinity`) to already-painted anchors — smoothly stepping front → side → rear — and
 *    records the explicit anchor provenance tree (`anchorLinks`) and any `weakLinks`.
 * 3. Schedules waves so Wave 0 is always `[0]` (prefill solo) and each subsequent wave ring requires co-visible
 *    3D-reprojected paint from earlier waves with zero mutual overlap clash.
 */
export function orderAutoregressiveViews(
  lists: ViewCellSet[],
  specs: ViewSpec[],
  chosen: number[],
  opts: AutoregressiveOrderOptions,
): AutoregressiveSchedule {
  if (!chosen.length) {
    return {
      order: [],
      waves: [],
      stats: { heroIndex: -1, meanContextShare: 0, minContextShare: 0, anchoredViews: 0, ringCount: 0, weakLinks: [], anchorLinks: [] },
    };
  }

  const G2 = opts.grid * opts.grid;
  const maxParallel = Math.max(1, opts.maxParallel ?? 1);
  const minContext = opts.minContext ?? 0.15;
  const idealContext = opts.idealContext ?? 0.35;
  const sceneDiag = opts.sceneDiag ?? estimateSceneDiag(specs, chosen);

  const ground = chosen.filter((k) => !opts.aerial?.[k]);
  const air = chosen.filter((k) => opts.aerial?.[k]);
  const primary = ground.length ? ground : air;

  // Build cell-presence histogram across primary chosen views to score hero centrality.
  const cellHits = new Uint16Array(G2);
  let maxCells = 1;
  for (const k of primary) {
    const cells = lists[k].cells;
    if (cells.length > maxCells) maxCells = cells.length;
    for (let i = 0; i < cells.length; i++) cellHits[cells[i]]++;
  }

  // Step 1: Prefill Hero Anchor (`v0`) — high coverage + high co-visibility bridge to sibling views.
  let hero = primary[0];
  let bestHeroScore = -1;
  for (let idx = 0; idx < primary.length; idx++) {
    const k = primary[idx];
    const cells = lists[k].cells;
    let shared = 0;
    for (let i = 0; i < cells.length; i++) if (cellHits[cells[i]] >= 2) shared++;
    const covNorm = cells.length / maxCells;
    const bridgeShare = cells.length > 0 ? shared / cells.length : 0;
    const rankBonus = 1 - idx / Math.max(1, primary.length);
    const score = covNorm * (0.60 + 0.35 * bridgeShare + 0.05 * rankBonus);
    if (score > bestHeroScore) {
      bestHeroScore = score;
      hero = k;
    }
  }

  // Step 2: Autoregressive Next-View Ordering (front hero -> adjacent side views -> rear).
  const painted = new Uint8Array(G2);
  if (opts.existing) for (let c = 0; c < G2; c++) if (opts.existing[c] > 0) painted[c] = 1;

  const mark = (k: number) => {
    const cells = lists[k].cells;
    for (let i = 0; i < cells.length; i++) painted[cells[i]] = 1;
  };
  const sharedFraction = (k: number) => {
    const cells = lists[k].cells;
    if (!cells.length) return 0;
    let n = 0;
    for (let i = 0; i < cells.length; i++) if (painted[cells[i]]) n++;
    return n / cells.length;
  };

  const order: number[] = [hero];
  const paintedAnchorIds: number[] = [hero];
  const contextShares: number[] = [];
  const anchorLinks: AutoregressiveAnchorLink[] = [
    { viewIndex: hero, parentIndex: null, contextShare: 0, poseAffinity: 1 },
  ];
  mark(hero);

  const rest = new Set(primary.filter((k) => k !== hero));
  while (rest.size > 0) {
    let best = -1;
    let bestScore = -1;
    let bestCtx = 0;
    let bestParent = hero;
    let bestParentAff = 0;

    let hasAnchored = false;
    for (const k of rest) {
      if (sharedFraction(k) >= minContext * 0.5) {
        hasAnchored = true;
        break;
      }
    }

    for (const k of rest) {
      const ctx = sharedFraction(k);
      if (hasAnchored && ctx < minContext * 0.5) continue;
      const fresh = 1 - ctx;
      const band = contextAnchorBand(ctx, idealContext);

      let top1 = 0, top2 = 0, top1Id = paintedAnchorIds[0];
      for (let a = 0; a < paintedAnchorIds.length; a++) {
        const aid = paintedAnchorIds[a];
        const aff = cameraPoseAffinity(specs[k], specs[aid], sceneDiag);
        if (aff > top1) { top2 = top1; top1 = aff; top1Id = aid; }
        else if (aff > top2) { top2 = aff; }
      }
      const poseCont = paintedAnchorIds.length >= 2 ? 0.65 * top1 + 0.35 * top2 : top1;
      const rankNorm = 1 - chosen.indexOf(k) / Math.max(1, chosen.length);
      const score = 0.48 * band + 0.32 * poseCont + 0.14 * fresh + 0.06 * rankNorm;

      if (score > bestScore) {
        bestScore = score;
        best = k;
        bestCtx = ctx;
        bestParent = top1Id;
        bestParentAff = top1;
      }
    }

    order.push(best);
    paintedAnchorIds.push(best);
    contextShares.push(bestCtx);
    anchorLinks.push({
      viewIndex: best,
      parentIndex: bestParent,
      contextShare: +bestCtx.toFixed(4),
      poseAffinity: +bestParentAff.toFixed(3),
    });
    mark(best);
    rest.delete(best);
  }

  // Aerial views paint last, ordered by painted overlap as well
  if (ground.length && air.length) {
    const airRest = new Set(air);
    while (airRest.size > 0) {
      let best = -1, bestScore = -1, bestCtx = 0;
      for (const k of airRest) {
        const ctx = sharedFraction(k);
        const s = contextAnchorBand(ctx, idealContext) + 0.2 * (1 - ctx);
        if (s > bestScore) { bestScore = s; best = k; bestCtx = ctx; }
      }
      let topId = paintedAnchorIds[0], topAff = 0;
      for (const aid of paintedAnchorIds) {
        const aff = cameraPoseAffinity(specs[best], specs[aid], sceneDiag);
        if (aff > topAff) { topAff = aff; topId = aid; }
      }
      order.push(best);
      paintedAnchorIds.push(best);
      contextShares.push(bestCtx);
      anchorLinks.push({
        viewIndex: best,
        parentIndex: topId,
        contextShare: +bestCtx.toFixed(4),
        poseAffinity: +topAff.toFixed(3),
      });
      mark(best);
      airRest.delete(best);
    }
  }

  // Step 3: Autoregressive Wave Rings (Wave 0 is ALWAYS `[0]`).
  const waves: number[][] = [];
  const done = new Uint8Array(G2);
  if (opts.existing) for (let c = 0; c < G2; c++) if (opts.existing[c] > 0) done[c] = 1;

  const pending = order.map((_, i) => i);
  while (pending.length > 0) {
    const headOrd = order[pending[0]];
    if (opts.aerial?.[headOrd]) {
      const vi = pending.shift()!;
      waves.push([vi]);
      for (const c of lists[order[vi]].cells) done[c] = 1;
      continue;
    }
    if (waves.length === 0 && !opts.existing) {
      const vi = pending.shift()!;
      waves.push([vi]);
      for (const c of lists[order[vi]].cells) done[c] = 1;
      continue;
    }

    const wave: number[] = [];
    const inWave = new Uint8Array(G2);
    for (const threshold of [minContext, minContext * 0.35, 0]) {
      for (let p = 0; p < pending.length && wave.length < maxParallel; p++) {
        const vi = pending[p];
        if (wave.includes(vi)) continue;
        if (opts.aerial?.[order[vi]]) break;
        const l = lists[order[vi]];
        const len = Math.max(1, l.cells.length);
        let touchesDone = 0, clash = 0;
        for (let i = 0; i < l.cells.length; i++) {
          const c = l.cells[i];
          if (done[c]) touchesDone++;
          if (inWave[c]) clash++;
        }
        if (touchesDone / len < threshold) continue;
        if (clash / len > 0.02) continue;
        wave.push(vi);
        for (let i = 0; i < l.cells.length; i++) inWave[l.cells[i]] = 1;
      }
      if (wave.length > 0) break;
    }
    if (!wave.length) wave.push(pending[0]);
    for (const vi of wave) {
      pending.splice(pending.indexOf(vi), 1);
      for (const c of lists[order[vi]].cells) done[c] = 1;
    }
    waves.push(wave);
  }

  const weakLinks = anchorLinks
    .slice(1)
    .filter((l) => l.contextShare < minContext * 0.5)
    .map((l) => l.viewIndex);
  const anchoredViews = contextShares.filter((c) => c >= minContext * 0.5).length;
  const meanContextShare = contextShares.length
    ? contextShares.reduce((a, b) => a + b, 0) / contextShares.length
    : 0;
  const minContextShare = contextShares.length ? Math.min(...contextShares) : 0;

  return {
    order,
    waves,
    stats: {
      heroIndex: hero,
      meanContextShare: +meanContextShare.toFixed(4),
      minContextShare: +minContextShare.toFixed(4),
      anchoredViews,
      ringCount: waves.length,
      weakLinks,
      anchorLinks,
    },
  };
}

export interface CleanupTarget {
  center: THREE.Vector3;
  normal: THREE.Vector3;
  radius: number;
  unpaintedCells: number;
  grazingCells: number;
  /** Weighted deficit priority score (higher = larger/more important unpainted or grazing patch). */
  score: number;
}

export interface FindCleanupTargetOptions {
  /** Absolute capture quality below which a painted cell counts as grazing / smeared (default `0.075`). */
  grazingAbs?: number;
  /** Weight multiplier for grazing cells relative to strictly unpainted (`1.0`) cells (default `0.65`). */
  grazingWeight?: number;
  /** Spatial clustering voxel size in metres (default `2.2`). */
  cell?: number;
  /** Maximum number of clustered targets to return (default `16`). */
  maxTargets?: number;
  /** Optional per-cell importance weights (e.g. player sightlines × surface weights). */
  weights?: ArrayLike<number>;
}

/**
 * Find the largest remaining unpainted OR shallow grazing-angle surface patches (e.g., under stair landings,
 * recessed window reveals, soffits) from the 256×256 UV geometry & quality maps.
 */
export function findUnpaintedGrazingTargets(
  pos: ArrayLike<number>,
  nrm: ArrayLike<number>,
  quality: ArrayLike<number>,
  opts: FindCleanupTargetOptions = {},
): { targets: CleanupTarget[]; coveredCells: number; unpaintedCells: number; grazingCells: number } {
  const grazingAbs = opts.grazingAbs ?? 0.075;
  const grazingWeight = opts.grazingWeight ?? 0.65;
  const cell = opts.cell ?? 2.2;
  const maxTargets = opts.maxTargets ?? 16;

  const groups = new Map<string, {
    sum: THREE.Vector3;
    nrm: THREE.Vector3;
    min: THREE.Vector3;
    max: THREE.Vector3;
    unpainted: number;
    grazing: number;
    score: number;
  }>();

  let coveredCells = 0, unpaintedCells = 0, grazingCells = 0;
  for (let i = 0; i < quality.length; i++) {
    if (nrm[4 * i + 3] < 0.5) continue;
    coveredCells++;
    const q = quality[i];
    const isUnpainted = !(q > PAINTED);
    const isGrazing = !isUnpainted && q < grazingAbs;
    if (!isUnpainted && !isGrazing) continue;

    if (isUnpainted) unpaintedCells++;
    else grazingCells++;

    const severity = isUnpainted ? 1 : grazingWeight * (1 - q / Math.max(1e-4, grazingAbs));
    const w = opts.weights && opts.weights[i] > 0 ? opts.weights[i] : 1;
    const x = pos[4 * i], y = pos[4 * i + 1], z = pos[4 * i + 2];
    const nx = nrm[4 * i], ny = nrm[4 * i + 1], nz = nrm[4 * i + 2];
    const key = `${Math.floor(x / cell)},${Math.floor(y / cell)},${Math.floor(z / cell)},${Math.round(nx)},${Math.round(ny)},${Math.round(nz)}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        sum: new THREE.Vector3(),
        nrm: new THREE.Vector3(),
        min: new THREE.Vector3(Infinity, Infinity, Infinity),
        max: new THREE.Vector3(-Infinity, -Infinity, -Infinity),
        unpainted: 0,
        grazing: 0,
        score: 0,
      };
      groups.set(key, g);
    }
    const wt = severity * w;
    g.sum.x += x * wt; g.sum.y += y * wt; g.sum.z += z * wt;
    g.nrm.x += nx; g.nrm.y += ny; g.nrm.z += nz;
    if (x < g.min.x) g.min.x = x; if (y < g.min.y) g.min.y = y; if (z < g.min.z) g.min.z = z;
    if (x > g.max.x) g.max.x = x; if (y > g.max.y) g.max.y = y; if (z > g.max.z) g.max.z = z;
    if (isUnpainted) g.unpainted++;
    else g.grazing++;
    g.score += wt;
  }

  const targets: CleanupTarget[] = [...groups.values()]
    .filter((g) => g.unpainted + g.grazing >= 3 && g.nrm.lengthSq() > 1e-8)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxTargets)
    .map((g) => {
      const center = g.sum.divideScalar(Math.max(1e-6, g.score));
      const normal = g.nrm.normalize();
      const radius = Math.max(0.4, 0.5 * g.max.distanceTo(g.min));
      return {
        center,
        normal,
        radius,
        unpaintedCells: g.unpainted,
        grazingCells: g.grazing,
        score: g.score,
      };
    });

  return { targets, coveredCells, unpaintedCells, grazingCells };
}

/**
 * Generate unobstructed, head-on cleanup camera candidates at multiple standoff distances aimed at the largest
 * remaining unpainted/grazing surfaces (under stair landings, recessed reveals, soffits), supporting both `level`
 * and `object` modes.
 */
export function buildCleanupCandidates(
  level: Pick<Level, 'bvh' | 'bounds' | 'mode'>,
  targets: CleanupTarget[],
  playerPoints: THREE.Vector3[],
  opts: { perTarget?: number; fov?: number; startId?: number } = {},
): ViewSpec[] {
  const perTarget = opts.perTarget ?? 4;
  const baseFov = opts.fov ?? 75;
  const startId = opts.startId ?? 0;
  const diag = Math.max(1, level.bounds.getSize(new THREE.Vector3()).length());
  const minY = level.bounds.min.y + 0.35;
  const ray = new THREE.Ray();
  const dir = new THREE.Vector3();
  const tg = new THREE.Vector3();
  const bt = new THREE.Vector3();
  const eye = new THREE.Vector3();
  const seen = new Set<string>();
  const out: ViewSpec[] = [];

  const centre = level.bounds.getCenter(new THREE.Vector3());
  const minClearDist = level.mode === 'object' ? Math.min(0.45, Math.max(0.15, diag * 0.14)) : 0.5;
  const hitSlack = level.mode === 'object' ? Math.min(0.25, Math.max(0.025, diag * 0.04)) : 0.35;
  const clearLine = (from: THREE.Vector3, to: THREE.Vector3) => {
    const d = from.distanceTo(to);
    if (d < minClearDist) return false;
    ray.origin.copy(from);
    ray.direction.copy(to).sub(from).divideScalar(d);
    const hit = level.bvh.raycastFirst(ray, THREE.DoubleSide);
    if (hit && hit.distance < d - hitSlack) return false;
    // In object mode, reject cameras trapped inside hollow cavities/bores (outward ray hits an enclosing shell)
    if (level.mode === 'object') {
      const outward = from.clone().sub(centre);
      if (outward.lengthSq() < 1e-6) return false;
      outward.normalize();
      ray.origin.copy(from);
      ray.direction.copy(outward);
      const shell = level.bvh.raycastFirst(ray, THREE.DoubleSide, 0, diag * 2);
      if (shell && shell.face && shell.face.normal.dot(outward) > 0) return false;
      // Also check straight away from target (`from - to`): if a bore ceiling/flange sits directly behind the camera, it's enclosed!
      const back = from.clone().sub(to).normalize();
      ray.origin.copy(from);
      ray.direction.copy(back);
      const behind = level.bvh.raycastFirst(ray, THREE.DoubleSide, 0, diag * 1.5);
      if (behind) return false;
    }
    return true;
  };

  const tryAdd = (from: THREE.Vector3, to: THREE.Vector3, fov: number) => {
    if (!clearLine(from, to)) return false;
    const key = `${Math.round(from.x * 2)},${Math.round(from.y * 2)},${Math.round(from.z * 2)}:${Math.round(to.x)},${Math.round(to.y)},${Math.round(to.z)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    out.push({ ...lookAt(from, to, fov, startId + out.length), kind: 'clean' });
    return true;
  };

  for (const t of targets) {
    let added = 0;

    // 1. Prefer walkable player spots with strong head-on cosine (`cos >= 0.45` prioritized so grazing surfaces get upgraded)
    if (playerPoints.length > 0 && level.mode !== 'object') {
      const ranked = playerPoints
        .map((e) => {
          const d = e.distanceTo(t.center);
          dir.copy(e).sub(t.center).divideScalar(Math.max(1e-6, d));
          const cos = dir.dot(t.normal);
          return { e, d, cos };
        })
        .filter((s) => s.d >= 1.3 && s.d <= Math.max(12, diag * 0.42) && s.cos > 0.35)
        // Strongly reward high head-on cosine (cos^2 / distance) to actively fix grazing smears
        .sort((a, b) => (b.cos * b.cos) / Math.max(1.5, b.d) - (a.cos * a.cos) / Math.max(1.5, a.d));

      const maxPlayer = Math.max(1, Math.ceil(perTarget * 0.6));
      for (const s of ranked) {
        if (added >= maxPlayer) break;
        if (tryAdd(s.e, t.center, baseFov)) added++;
      }
    }

    // 2. Multi-distance head-on reveal / under-landing probes along the patch normal + gentle oblique offsets
    if (added < perTarget) {
      const n = t.normal;
      tg.set(Math.abs(n.y) < 0.92 ? 0 : 1, Math.abs(n.y) < 0.92 ? 1 : 0, 0).cross(n).normalize();
      bt.crossVectors(n, tg);
      const nearDist = level.mode === 'object'
        ? Math.max(0.55, Math.min(diag * 0.65, Math.max(t.radius * 1.9, diag * 0.35)))
        : Math.max(1.6, Math.min(3.0, t.radius * 1.8 + 1.1));
      const midDist = level.mode === 'object'
        ? Math.max(nearDist * 1.35, Math.min(diag * 0.95, t.radius * 2.7))
        : Math.max(2.8, Math.min(5.2, t.radius * 2.5 + 1.8));
      const probes: [number, number, number, number][] = [
        [0, 0, 1, nearDist],           // close head-on reveal / under-landing shot (high cos -> cures grazing)
        [0, 0, 1, midDist],            // mid-distance framing shot (richer surrounding 3D context)
        [0.36, 0.06, 0.93, midDist],   // gentle oblique left
        [-0.36, 0.06, 0.93, midDist],  // gentle oblique right
        [0, -0.22, 0.975, nearDist],   // slight upward peek under soffits / stair landings
      ];
      for (const [ox, oy, oz, dist] of probes) {
        if (added >= perTarget) break;
        dir.set(0, 0, 0).addScaledVector(tg, ox).addScaledVector(bt, oy).addScaledVector(n, oz).normalize();
        eye.copy(t.center).addScaledVector(dir, dist);
        if (level.mode !== 'object' && eye.y < minY) eye.y = minY;
        const fov = level.mode === 'object' ? Math.round(THREE.MathUtils.clamp(baseFov - 10, 48, 72)) : baseFov;
        if (tryAdd(eye, t.center, fov)) added++;
      }

      // 3. Hemisphere escape-cone fallback for interior bores & deep pockets in object mode (#5):
      //    when head-on probes hit an opposite bore wall or overhang, cast wide-angle escape rays (up to 82° off normal)
      //    to find clear axial aperture sightlines straight into the pocket.
      if (added < perTarget && level.mode === 'object') {
        const objR = diag * 0.5;
        const eps = Math.max(0.005, 0.015 * objR);
        const origin = t.center.clone().addScaledVector(n, eps);
        const golden = Math.PI * (3 - Math.sqrt(5));
        const escapes: { dVec: THREE.Vector3; cos: number }[] = [];
        for (let k = 0; k < 24; k++) {
          const z = 0.88 - (0.74 * (k + 0.5)) / 24;
          const r = Math.sqrt(Math.max(0, 1 - z * z));
          const phi = k * golden;
          dir.set(0, 0, 0).addScaledVector(tg, r * Math.cos(phi)).addScaledVector(bt, r * Math.sin(phi)).addScaledVector(n, z).normalize();
          if (Math.abs(dir.y) > 0.985) { dir.x += 0.14; dir.normalize(); }
          ray.origin.copy(origin);
          ray.direction.copy(dir);
          const hitOut = level.bvh.raycastFirst(ray, THREE.DoubleSide, 0, Math.max(0.6, diag * 1.1));
          if (!hitOut) escapes.push({ dVec: dir.clone(), cos: z });
        }
        const chosen: THREE.Vector3[] = [];
        const exitDist = Math.max(midDist, objR * 1.45);
        for (const esc of escapes.sort((a, b) => b.cos - a.cos)) {
          if (added >= perTarget) break;
          if (chosen.some((c) => c.dot(esc.dVec) > 0.82)) continue;
          eye.copy(t.center).addScaledVector(esc.dVec, exitDist);
          const fov = Math.round(THREE.MathUtils.clamp(baseFov - 14, 44, 66));
          if (tryAdd(eye, t.center, fov)) {
            chosen.push(esc.dVec);
            added++;
          }
        }
      }
    }
  }

  return out;
}

export interface CleanupScoreInput {
  candidate: ViewSpec;
  /** Painted anchor views already projected onto the 3D mesh (with optional UV cell sets for true co-visibility). */
  paintedAnchors: { spec: ViewSpec; cells?: Int32Array }[];
  /** Number of unpainted or grazing-poor pixels in the probe frame. */
  deficitPx: number;
  /** Number of visible geometry pixels in the probe frame. */
  geoPx: number;
  /** Total pixels in the probe frame (`probeSize * probeSize`). */
  totalPx: number;
  /** Structural face stats for `paintability`. */
  shape: Pick<ViewFeatures, 'sky' | 'faces' | 'maxFace'>;
  sceneDiag: number;
  /** Optional mean surface-to-camera cosine across deficit pixels (`0..1`) to favour head-on anti-grazing shots. */
  meanDeficitCos?: number;
  /** Optional binary grid of UV cells seen by this candidate for geometric co-visibility fusion. */
  targetCells?: Uint8Array;
  /** Historical trust factor for this camera pitch band (`0..1`, default `1`). */
  trust?: number;
  /** Minimum fraction of the frame that must be unpainted/grazing to justify an extra view (default `0.015`). */
  minDeficitShare?: number;
}

export interface CleanupScoreResult {
  score: number;
  deficitShare: number;
  contextShare: number;
  poseCoVisibility: number;
  worthPainting: boolean;
}

/**
 * Score a cleanup candidate by combining deficit area, head-on viewing cosine, view paintability, AVM pose-ranked
 * co-visibility (fused with UV-cell overlap when available), and 3D reprojection context balance.
 */
export function scoreCleanupCandidate(input: CleanupScoreInput): CleanupScoreResult {
  const totalPx = Math.max(1, input.totalPx);
  const deficitShare = input.deficitPx / totalPx;
  const contextShare = input.geoPx > 0 ? Math.max(0, Math.min(1, 1 - input.deficitPx / input.geoPx)) : 0;
  const minDeficitShare = input.minDeficitShare ?? 0.015;

  if (deficitShare < minDeficitShare || input.geoPx < 0.05 * totalPx) {
    return { score: 0, deficitShare, contextShare, poseCoVisibility: 0, worthPainting: false };
  }

  let poseCoVisibility = 0.5;
  if (input.paintedAnchors.length > 0) {
    const top = rankAnchorViewsByPose(input.candidate, input.paintedAnchors, 3, input.sceneDiag, {
      targetCells: input.targetCells,
    });
    poseCoVisibility = top.reduce((s, r) => s + r.affinity, 0) / top.length;
  }

  const paint = paintability({
    pitch: input.candidate.pitch,
    sky: input.shape.sky,
    faces: input.shape.faces,
    maxFace: input.shape.maxFace,
    context: contextShare,
  });

  const anchorFactor = 0.40 + 0.60 * contextAnchorBand(contextShare, 0.42);
  const poseFactor = 0.45 + 0.55 * poseCoVisibility;
  const cosFactor = input.meanDeficitCos !== undefined
    ? 0.45 + 0.55 * THREE.MathUtils.clamp(input.meanDeficitCos, 0, 1)
    : 1;
  const trust = input.trust ?? 1;

  const score = input.deficitPx * paint * poseFactor * anchorFactor * cosFactor * trust;
  const worthPainting = score >= minDeficitShare * 0.50 * totalPx;

  return {
    score,
    deficitShare,
    contextShare,
    poseCoVisibility,
    worthPainting,
  };
}
