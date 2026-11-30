import { CONSERVATIVE_MATERIAL, materialResponse, type MaterialAssignments } from './material-presets';
import { withOcclusion, type AoMap } from './ao';

/** All channels have the same dimensions, UV layout, row order and source crop. Albedo stays in the paint atlas. */
export interface AlignedMapSource {
  size: number;
  layoutHash: string;
  kind: 'dedicated-height' | 'predicted-height' | 'intrinsic-pbr' | 'legacy-normal' | 'flat';
  /** Normalized height, RGBA8 with the value in R. Never made from raw global albedo brightness. */
  height?: Uint8ClampedArray;
  /** Optional existing tangent-space normals, used only when there is no height. */
  normal?: Uint8ClampedArray;
  /** Optional refined micro-normal detail fused atop physical height slopes when `kind === 'intrinsic-pbr'`. */
  refinedNormal?: Uint8ClampedArray;
  /** RGBA8; the roughness value is in G, with variations around roughnessBase. */
  roughness?: Uint8ClampedArray;
  /** Optional aligned per-texel linear metallic channel (RGBA8, value in B at `i + 2`). */
  metalness?: Uint8ClampedArray;
  /** Optional aligned convex-edge wear mask (RGBA8, value in R at `i`) for bare-metal exposure and edge polishing. */
  edgeWear?: Uint8ClampedArray;
  roughnessBase: number;
  defaultRoughness?: number;
  /** Authored absolute maps are centered per material; relative prediction fields have a known shared baseline. */
  roughnessMode?: 'absolute' | 'relative';
  /** Preset assignments already folded into an `intrinsic-pbr` source so matching parts retain calibrated oxide/weathering values. */
  bakedPresets?: MaterialAssignments;
}

export interface ToksvigOptions {
  /** Baked Toksvig normal-variance-to-roughness anti-aliasing strength (`0` = off, `1` = physically calibrated default). */
  strength?: number;
  /** Weight for continuous 3D geometric normal variance across same-part micro-bevels/grooves/threads (default `0.45`). */
  geomWeight?: number;
  /** Upper cap on injected normal-distribution variance `sigma^2` (default `0.35`). */
  maxVariance?: number;
  /** Optional per-texel skip mask (`1` = leave roughness untouched, e.g. unassigned legacy-normal passthrough). */
  skip?: Uint8Array;
}

export interface ToksvigStats {
  applied: boolean;
  pixelsLifted: number;
  meanRoughnessDelta: number;
  maxRoughnessDelta: number;
}

const NRM_LUT = Float32Array.from({ length: 256 }, (_, v) => (v - 127.5) / 127.5);
const TOKSVIG_W = [1, 2, 1, 2, 4, 2, 1, 2, 1] as const;

/**
 * Baked Toksvig / GGX specular anti-aliasing (#6): converts local 3×3 tangent-space normal variance (and continuous
 * 3D geometric normal variance across fine ridges, grooves, threads, and bevels) into physically calibrated GGX
 * perceptual roughness (`r_out = (min(1, r^4 + 2 * sigma^2))^(1/4)`), eliminating specular fireflies across all
 * renderers while leaving smooth/flat regions bit-exact.
 */
export function applyToksvigRoughness(
  normal: Uint8ClampedArray,
  orm: Uint8ClampedArray,
  geometry: { pos: Float32Array; nrm: Float32Array },
  size: number,
  opts: ToksvigOptions = {},
): ToksvigStats {
  const strength = opts.strength ?? 1;
  if (!Number.isFinite(strength) || strength <= 0) {
    return { applied: false, pixelsLifted: 0, meanRoughnessDelta: 0, maxRoughnessDelta: 0 };
  }
  const geomWeight = opts.geomWeight ?? 0.45;
  const maxVariance = opts.maxVariance ?? 0.35;
  const skip = opts.skip;
  const count = size * size;
  const { pos, nrm } = geometry;

  // Precompute integer part IDs (`-1` where geometry is invalid) once to avoid inner-loop Float32 rounding.
  const partIds = new Int16Array(count);
  for (let p = 0; p < count; p++) {
    partIds[p] = nrm[4 * p + 3] >= 0.5 ? Math.round(pos[4 * p + 3]) - 1 : -1;
  }

  let pixelsLifted = 0;
  let validCount = 0;
  let deltaSum = 0;
  let maxDelta = 0;

  for (let y = 0; y < size; y++) {
    const y0 = y > 0 ? y - 1 : 0;
    const y1 = y + 1 < size ? y + 1 : size - 1;
    for (let x = 0; x < size; x++) {
      const p = y * size + x;
      const label = partIds[p];
      if (label < 0 || (skip && skip[p])) continue;
      validCount++;

      const pi = 4 * p;
      const px = pos[pi], py = pos[pi + 1], pz = pos[pi + 2];
      const gnx0 = nrm[pi], gny0 = nrm[pi + 1], gnz0 = nrm[pi + 2];

      // Measure local 3D texel spacing from cardinal same-part neighbours so UV chart jumps never inject bogus variance.
      let minStepSq = Infinity;
      if (x > 0 && partIds[p - 1] === label) {
        const qi = pi - 4;
        const dx = pos[qi] - px, dy = pos[qi + 1] - py, dz = pos[qi + 2] - pz;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > 1e-12 && d2 < minStepSq) minStepSq = d2;
      }
      if (x + 1 < size && partIds[p + 1] === label) {
        const qi = pi + 4;
        const dx = pos[qi] - px, dy = pos[qi + 1] - py, dz = pos[qi + 2] - pz;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > 1e-12 && d2 < minStepSq) minStepSq = d2;
      }
      if (y > 0 && partIds[p - size] === label) {
        const qi = (p - size) * 4;
        const dx = pos[qi] - px, dy = pos[qi + 1] - py, dz = pos[qi + 2] - pz;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > 1e-12 && d2 < minStepSq) minStepSq = d2;
      }
      if (y + 1 < size && partIds[p + size] === label) {
        const qi = (p + size) * 4;
        const dx = pos[qi] - px, dy = pos[qi + 1] - py, dz = pos[qi + 2] - pz;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > 1e-12 && d2 < minStepSq) minStepSq = d2;
      }
      const maxContSq = Number.isFinite(minStepSq) ? Math.max(1e-8, 16 * minStepSq) : Infinity;

      let tnx = 0, tny = 0, tnz = 0, tw = 0;
      let gnx = 0, gny = 0, gnz = 0, gw = 0;

      for (let ny = y0; ny <= y1; ny++) {
        const wy = ny - y + 1;
        const row = ny * size;
        for (let nx = x > 0 ? x - 1 : 0, x1 = x + 1 < size ? x + 1 : size - 1; nx <= x1; nx++) {
          const q = row + nx;
          if (partIds[q] !== label) continue;
          const qi = 4 * q;
          if (q !== p) {
            const dx = pos[qi] - px, dy = pos[qi + 1] - py, dz = pos[qi + 2] - pz;
            if (dx * dx + dy * dy + dz * dz > maxContSq) continue;
          }
          const qgnx = nrm[qi], qgny = nrm[qi + 1], qgnz = nrm[qi + 2];
          const gDot = q === p ? 1 : gnx0 * qgnx + gny0 * qgny + gnz0 * qgnz;
          if (gDot < 0.25) continue;
          const w = TOKSVIG_W[wy * 3 + (nx - x + 1)];
          gnx += qgnx * w; gny += qgny * w; gnz += qgnz * w; gw += w;

          // Tangent-space normals are averaged only across compatible tangent frames (`gDot >= 0.72`).
          if (gDot >= 0.72) {
            const tx = NRM_LUT[normal[qi]];
            const ty = NRM_LUT[normal[qi + 1]];
            const tz = Math.max(0.05, NRM_LUT[normal[qi + 2]]);
            const inv = w / Math.hypot(tx, ty, tz);
            tnx += tx * inv; tny += ty * inv; tnz += tz * inv; tw += w;
          }
        }
      }

      const lt = tw > 0 ? Math.min(1, Math.hypot(tnx, tny, tnz) / tw) : 1;
      const lg = gw > 0 ? Math.min(1, Math.hypot(gnx, gny, gnz) / gw) : 1;
      const varT = lt < 0.9999 ? (1 - Math.max(0.25, lt)) / Math.max(0.25, lt) : 0;
      const varG = lg < 0.9999 ? (1 - Math.max(0.35, lg)) / Math.max(0.35, lg) : 0;
      const sigma2 = Math.min(maxVariance, strength * (varT + geomWeight * varG));
      if (sigma2 <= 1e-6) continue;

      const q0 = orm[pi + 1];
      const r0 = q0 / 255;
      const r2 = r0 * r0;
      const rNew = Math.sqrt(Math.sqrt(Math.min(1, r2 * r2 + 2 * sigma2)));
      const qNew = Math.min(255, Math.max(q0, Math.round(rNew * 255)));
      if (qNew > q0) {
        orm[pi + 1] = qNew;
        pixelsLifted++;
        const delta = (qNew - q0) / 255;
        deltaSum += delta;
        if (delta > maxDelta) maxDelta = delta;
      }
    }
  }

  return {
    applied: true,
    pixelsLifted,
    meanRoughnessDelta: validCount ? +(deltaSum / validCount).toFixed(4) : 0,
    maxRoughnessDelta: +maxDelta.toFixed(4),
  };
}

export function validateAlignedSource(source: AlignedMapSource) {
  if (!Number.isInteger(source.size) || source.size < 1 || !source.layoutHash ||
      !Number.isFinite(source.roughnessBase) || source.roughnessBase < 0 || source.roughnessBase > 1)
    throw new Error('Invalid aligned map metadata');
  if (!['dedicated-height', 'predicted-height', 'intrinsic-pbr', 'legacy-normal', 'flat'].includes(source.kind) ||
      (source.roughnessMode !== undefined && !['absolute', 'relative'].includes(source.roughnessMode)) ||
      (source.defaultRoughness !== undefined && (!Number.isFinite(source.defaultRoughness) || source.defaultRoughness < 0 || source.defaultRoughness > 1)))
    throw new Error('Invalid aligned map source or default roughness');
  for (const [name, data] of [
    ['height', source.height],
    ['normal', source.normal],
    ['refinedNormal', source.refinedNormal],
    ['roughness', source.roughness],
    ['metalness', source.metalness],
    ['edgeWear', source.edgeWear],
  ] as const)
    if (data && data.length !== source.size * source.size * 4) throw new Error(`${name} map does not match the aligned map dimensions`);
  if ((source.kind.endsWith('height') || source.kind === 'intrinsic-pbr') && !source.height)
    throw new Error('The aligned set is missing its height source');
}

/** Derive lighting channels together, in the SAME atlas coordinates. Dedicated height always wins over normals. */
export function buildAlignedMaps(source: AlignedMapSource, geometry: { pos: Float32Array; nrm: Float32Array },
  labels: string[], assignments: MaterialAssignments, strength = 1, toksvig = 1) {
  validateAlignedSource(source);
  if (!Number.isFinite(strength) || strength < 0) throw new Error('Relief strength must be non-negative and finite');
  if (!Number.isFinite(toksvig) || toksvig < 0) throw new Error('Toksvig strength must be non-negative and finite');
  const { size } = source, count = size * size;
  if (geometry.pos.length !== count * 4 || geometry.nrm.length !== count * 4) throw new Error('Map geometry has a different resolution');
  const normal = source.normal && !source.height ? new Uint8ClampedArray(source.normal) : new Uint8ClampedArray(count * 4);
  const orm = new Uint8ClampedArray(count * 4);
  const responses = labels.map(label => materialResponse(label, assignments));
  const heights = source.height ? new Float32Array(count) : undefined;
  const partIds = new Int16Array(count);
  for (let p = 0; p < count; p++) partIds[p] = Math.round(geometry.pos[4 * p + 3]) - 1;
  const roughnessBases = new Float32Array(labels.length).fill(source.roughnessBase);
  const partMeanSrcMetal = new Float32Array(labels.length);
  if (source.roughness && source.roughnessMode === 'absolute') {
    const histograms = labels.map(() => new Uint32Array(256)), counts = new Uint32Array(labels.length);
    for (let p = 0; p < count; p++) { const label = partIds[p]; if (histograms[label] && geometry.nrm[p * 4 + 3] > .5) { histograms[label][source.roughness[p * 4 + 1]]++; counts[label]++; } }
    for (let label = 0; label < labels.length; label++) if (counts[label]) {
      let total = 0;
      for (let value = 0; value < 256; value++) { total += histograms[label][value]; if (total > (counts[label] - 1) / 2) { roughnessBases[label] = value / 255; break; } }
    }
  }
  if (source.kind === 'intrinsic-pbr' && source.metalness) {
    const sums = new Float64Array(labels.length), counts = new Uint32Array(labels.length);
    for (let p = 0; p < count; p++) {
      const label = partIds[p];
      if (label >= 0 && label < labels.length && geometry.nrm[p * 4 + 3] > .5) {
        sums[label] += source.metalness[p * 4 + 2] / 255;
        counts[label]++;
      }
    }
    for (let label = 0; label < labels.length; label++) if (counts[label]) partMeanSrcMetal[label] = sums[label] / counts[label];
  }
  const isIntrinsic = source.kind === 'intrinsic-pbr';
  const hMacroStep = isIntrinsic ? Math.max(1, Math.round(size / 2048)) : 1;
  const minIntrinsicH = hMacroStep > 1 ? 0.00118 : 0.00078;
  if (heights) for (let p = 0; p < count; p++) {
    const response = responses[partIds[p]] ?? CONSERVATIVE_MATERIAL;
    const hMetres = isIntrinsic ? Math.max(response.heightMetres, minIntrinsicH) : response.heightMetres;
    heights[p] = (source.height![4 * p] / 255 - .5) * hMetres;
  }
  const slope = (p: number, lo: number, hi: number, label: number) => {
    if (lo < 0 || hi >= count || partIds[lo] !== label || partIds[hi] !== label || geometry.nrm[lo * 4 + 3] < .5 || geometry.nrm[hi * 4 + 3] < .5) return 0;
    if (source.height && (!source.height[lo * 4 + 3] || !source.height[hi * 4 + 3] || !source.height[p * 4 + 3])) return 0;
    // Reject a neighbouring UV island with a different surface orientation (allow smooth curved cylinders down to dot 0.80).
    const dot = (q: number) => geometry.nrm[p * 4] * geometry.nrm[q * 4] + geometry.nrm[p * 4 + 1] * geometry.nrm[q * 4 + 1] + geometry.nrm[p * 4 + 2] * geometry.nrm[q * 4 + 2];
    if (dot(lo) < .80 || dot(hi) < .80) return 0;
    const distance = Math.hypot(geometry.pos[hi * 4] - geometry.pos[lo * 4], geometry.pos[hi * 4 + 1] - geometry.pos[lo * 4 + 1], geometry.pos[hi * 4 + 2] - geometry.pos[lo * 4 + 2]);
    return distance > 1e-7 ? (heights![hi] - heights![lo]) / distance : 0;
  };
  const legacySkip = !heights && source.normal ? new Uint8Array(count) : undefined;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const p = y * size + x, i = p * 4, label = partIds[p], response = responses[label] ?? CONSERVATIVE_MATERIAL;
    if (!source.normal || heights) { normal[i] = normal[i + 1] = 128; normal[i + 2] = normal[i + 3] = 255; }
    const labelName = label >= 0 ? labels[label] : undefined;
    const presetName = labelName !== undefined ? assignments[labelName] : undefined;
    const assigned = !!presetName;
    const bakedPreset = labelName !== undefined ? source.bakedPresets?.[labelName] : undefined;
    const intrinsicMatched = isIntrinsic && presetName === bakedPreset;
    const sourceBase = roughnessBases[label] ?? source.roughnessBase;
    const base = assigned ? response.roughness : source.roughnessMode === 'absolute' ? sourceBase : source.defaultRoughness ?? source.roughnessBase;
    const rough = source.roughness ? source.roughness[i + 1] / 255 - sourceBase : 0;
    const wear = source.edgeWear ? source.edgeWear[i] / 255 : 0;
    const srcMetal = source.metalness ? source.metalness[i + 2] / 255 : 0;
    const strictlyDielectric = assigned && presetName !== 'metal' && presetName !== 'painted-metal' && presetName !== 'hard-surface';
    let metal: number;
    if (intrinsicMatched && source.metalness) {
      // Preserve physically decomposed oxide/verdigris/grime dielectric suppression & bare-metal chips verbatim.
      metal = srcMetal;
    } else if (strictlyDielectric) {
      metal = 0;
    } else if (assigned && response.metalness) {
      if (isIntrinsic && source.metalness && partMeanSrcMetal[label] > 0.25) {
        metal = srcMetal * (response.metalness / Math.max(0.35, partMeanSrcMetal[label]));
      } else {
        metal = source.metalness ? 0.35 * response.metalness + 0.65 * srcMetal + 0.12 * wear : response.metalness;
      }
    } else if (assigned && (presetName === 'painted-metal' || presetName === 'hard-surface')) {
      metal = Math.max(srcMetal * 0.6, wear * (presetName === 'painted-metal' ? 0.65 : 0.35));
    } else {
      metal = srcMetal;
    }
    metal = Math.min(1, Math.max(0, metal));
    // Intrinsic PBR already folds edge-wear polish into `source.roughness`, so never subtract `wearPolish` twice!
    const wearPolish = isIntrinsic ? 0 : wear * (strictlyDielectric ? 0.04 : 0.12);
    const outRough = intrinsicMatched && source.roughness
      ? source.roughness[i + 1] / 255
      : base + rough * (assigned ? response.roughnessGain : 1) - wearPolish;
    orm[i] = source.roughness?.[i] ?? 255;
    orm[i + 1] = Math.round(255 * Math.min(1, Math.max(.08, outRough)));
    orm[i + 2] = Math.round(255 * metal); orm[i + 3] = 255;
    if (label < 0 || geometry.nrm[i + 3] < .5) continue;
    if (!assigned && !heights && source.normal) {
      if (legacySkip) legacySkip[p] = 1;
      continue;
    }
    let nx = 0, ny = 0, nz = 1;
    if (heights) {
      nx = x > 0 && x + 1 < size ? -slope(p, p - 1, p + 1, label) * strength : 0;
      ny = y > 0 && y + 1 < size ? slope(p, p - size, p + size, label) * strength : 0;
      if (hMacroStep > 1) {
        const mx = x >= hMacroStep && x + hMacroStep < size ? -slope(p, p - hMacroStep, p + hMacroStep, label) * strength : 0;
        const my = y >= hMacroStep && y + hMacroStep < size ? slope(p, p - hMacroStep * size, p + hMacroStep * size, label) * strength : 0;
        const step2 = hMacroStep * 2;
        const cx = x >= step2 && x + step2 < size ? -slope(p, p - step2, p + step2, label) * strength : 0;
        const cy = y >= step2 && y + step2 < size ? slope(p, p - step2 * size, p + step2 * size, label) * strength : 0;
        nx = 0.42 * nx + 0.48 * mx + 0.25 * cx;
        ny = 0.42 * ny + 0.48 * my + 0.25 * cy;
      }
      if (source.refinedNormal && (source.kind === 'intrinsic-pbr' || source.kind === 'predicted-height')) {
        const mGain = (isIntrinsic ? (hMacroStep > 1 ? 0.58 : 0.42) : 0.30) * strength;
        nx += (source.refinedNormal[i] / 127.5 - 1) * mGain;
        ny += (source.refinedNormal[i + 1] / 127.5 - 1) * mGain;
      }
      const limit = isIntrinsic ? Math.max(response.maxSlope, 0.52) : response.maxSlope, magnitude = Math.hypot(nx, ny);
      if (magnitude > limit) { nx *= limit / magnitude; ny *= limit / magnitude; }
    } else if (source.normal) {
      const gain = (assigned ? response.fallbackRelief : CONSERVATIVE_MATERIAL.fallbackRelief) * strength;
      nx = (source.normal[i] / 127.5 - 1) * gain;
      ny = (source.normal[i + 1] / 127.5 - 1) * gain;
      nz = Math.max(.1, source.normal[i + 2] / 127.5 - 1);
      const magnitude = Math.hypot(nx, ny), limit = nz * response.maxSlope;
      if (magnitude > limit) { nx *= limit / magnitude; ny *= limit / magnitude; }
    }
    const length = Math.hypot(nx, ny, nz);
    normal[i] = (nx / length * .5 + .5) * 255;
    normal[i + 1] = (ny / length * .5 + .5) * 255;
    normal[i + 2] = (nz / length * .5 + .5) * 255;
  }
  const toksvigStats = toksvig > 0
    ? applyToksvigRoughness(normal, orm, geometry, size, { strength: toksvig, skip: legacySkip })
    : { applied: false, pixelsLifted: 0, meanRoughnessDelta: 0, maxRoughnessDelta: 0 };
  return { normal, orm, toksvig: toksvigStats };
}

export interface SeparatePbrChannels {
  size: number;
  normal: Uint8ClampedArray;
  orm: Uint8ClampedArray;
  roughness: Uint8ClampedArray;
  metalness: Uint8ClampedArray;
  occlusion: Uint8ClampedArray;
  height: Uint8ClampedArray;
}

/**
 * Unpack an aligned PBR set (plus optional baked `AoMap`) into both packed glTF `orm` and separate linear grayscale
 * RGBA8 maps (`roughness`, `metalness`, `occlusion`, `height`, `normal`) sharing exact island alignment.
 */
export function unpackLinearPbrChannels(
  maps: { size: number; normal: Uint8ClampedArray; orm: Uint8ClampedArray; source?: AlignedMapSource },
  ao?: AoMap,
  fullGuide?: { pos: Float32Array; nrm: Float32Array },
): SeparatePbrChannels {
  const { size } = maps, N = size * size;
  const orm = ao ? withOcclusion(maps.orm, size, ao, fullGuide) : new Uint8ClampedArray(maps.orm);
  const roughness = new Uint8ClampedArray(N * 4);
  const metalness = new Uint8ClampedArray(N * 4);
  const occlusion = new Uint8ClampedArray(N * 4);
  const height = new Uint8ClampedArray(N * 4);
  const srcH = maps.source?.height;

  for (let i = 0; i < N * 4; i += 4) {
    const occ = orm[i], rgh = orm[i + 1], met = orm[i + 2];
    occlusion[i] = occlusion[i + 1] = occlusion[i + 2] = occ; occlusion[i + 3] = 255;
    roughness[i] = roughness[i + 1] = roughness[i + 2] = rgh; roughness[i + 3] = 255;
    metalness[i] = metalness[i + 1] = metalness[i + 2] = met; metalness[i + 3] = 255;
    const h = srcH ? srcH[i] : 128;
    height[i] = height[i + 1] = height[i + 2] = h; height[i + 3] = 255;
  }
  return { size, normal: new Uint8ClampedArray(maps.normal), orm, roughness, metalness, occlusion, height };
}
