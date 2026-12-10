// SPDX-License-Identifier: Apache-2.0
// Nano Banana 3 (gemini-nano-banana-3) Promptable Dense Visual Perception prompts and decoders.
// Exact TypeScript implementation of Google's Hilbert-curve RGB metric depth + 9-anchor OpenGL normals contract.

export type DepthPromptPreset = 'default_calibrated' | 'scene_calibrated_strict' | 'far_scene_10x_500m';
export type DepthSteeringMode = 'none' | 'glass_see_through' | 'glass_first_surface';
export type NormalPromptPreset = 'default_8_anchor' | 'structural_9_anchor' | 'anti_wall_drift';
export type NormalSteeringMode = 'none' | 'mirror_first_surface' | 'mirror_reflection';

export const DEPTH_PROMPTS: Record<DepthPromptPreset, string> = {
  default_calibrated:
    '[TASK: MONOCULAR_METRIC_DEPTH] Produce a metric depth visualization for this image using strictly this continuous rainbow color gradient in meters (do not use any other colormap): black at 0m, dark red at 0.38m, red at 0.80m, orange at 1.28m, yellow at 1.83m, yellow-green at 2.47m, green at 3.23m, aquamarine at 4.14m, cyan at 5.28m, sky blue at 6.73m, blue at 8.71m, violet at 11.6m, magenta at 16.5m, pink at 27.4m, pale pink at 50m, and white at infinity. Along receding ground planes, start at the true physical distance of the bottom image border (~1m on close-ups, ~2m in rooms, ~5-7m cyan/sky blue in street scenes) and blend smoothly without original colors, textures, or shadows.',
  scene_calibrated_strict:
    '[TASK: MONOCULAR_METRIC_DEPTH] Produce a pixel-aligned metric depth map registered 1:1 to this image, using a continuous rainbow color gradient for true distance in meters: black at 0m, dark red at 0.38m, red at 0.80m, orange at 1.28m, yellow at 1.83m, yellow-green at 2.47m, green at 3.23m, aquamarine at 4.14m, cyan at 5.28m, sky blue at 6.73m, blue at 8.71m, violet at 11.6m, magenta at 16.5m, pink at 27.4m, pale pink at 50m, and white at infinity. Calibrate foreground ground distance to camera geometry (close-ups ~0.5-2m, indoor rooms ~1.5-8m, large halls ~2.5-20m, outdoor streets starting around ~5-7m cyan/sky blue at the bottom border and receding to 30-80m+ pale pink and white sky) with sharp silhouettes and smooth planar gradients, zero textures, original colors, or shadows.',
  far_scene_10x_500m:
    '[TASK: MONOCULAR_METRIC_DEPTH] Produce a metric depth visualization for this wide outdoor or aerial scene using strictly this continuous 10x-scaled rainbow color gradient in meters (do not use any other colormap): black at 0m, dark red at 3.8m, red at 8.0m, orange at 12.8m, yellow at 18.3m, yellow-green at 24.7m, green at 32.3m, aquamarine at 41.4m, cyan at 52.8m, sky blue at 67.3m, blue at 87.1m, violet at 116m, magenta at 165m, pink at 274m, pale pink at 500m, and white at infinity. Blend smoothly across receding terrain and structures without original colors, textures, or shadows.',
};

export const DEPTH_PROMPT_SCALES: Record<DepthPromptPreset, number> = {
  default_calibrated: 1.0,
  scene_calibrated_strict: 1.0,
  far_scene_10x_500m: 10.0,
};

const DEPTH_STEERING_SUFFIXES: Record<DepthSteeringMode, string> = {
  none: '',
  glass_see_through:
    'In the case of transparent surfaces (e.g. glass, window), ignore them. Predict the depth of the scene visible through these transparent objects.',
  glass_first_surface:
    'In the case of transparent surfaces (e.g. glass, window), you will predict the depth of the first surface, even if it is transparent.',
};

export const NORMAL_PROMPTS: Record<NormalPromptPreset, string> = {
  default_8_anchor:
    'Generate a camera-space 3D surface normal map aligned 1:1 with every pixel of this image (+x right, +y up, +z toward viewer; R = (1 - nx)/2 * 255, G = (1 + ny)/2 * 255, B = (1 + nz)/2 * 255): camera-facing (+Z) is light blue (128, 128, 255), left-facing (-X) is pinkish red (255, 128, 128), right-facing (+X) is teal (0, 128, 128), upward-facing (+Y) is light green (128, 255, 128), downward-facing (-Y) is purple (128, 0, 128), tilted up+camera is pale cyan (128, 218, 218), tilted left+camera is orchid pink (218, 128, 218), and tilted right+camera is medium blue (37, 128, 218), blending smoothly across curves while stripping away all lighting, shadows, and textures.',
  structural_9_anchor:
    '[TASK: SURFACE_NORMAL_ESTIMATION] Generate a camera-space 3D surface normal map aligned 1:1 with every pixel of this image (+x right, +y up, +z toward viewer; R = (1 - nx)/2 * 255, G = (1 + ny)/2 * 255, B = (1 + nz)/2 * 255): camera-facing (+Z) is light blue (128, 128, 255), left-facing (-X) is pinkish red (255, 128, 128), right-facing (+X) is teal (0, 128, 128), upward-facing (+Y) is light green (128, 255, 128), downward-facing (-Y) is purple (128, 0, 128), tilted up+camera is pale cyan (128, 218, 218), tilted down+camera is indigo-violet (128, 37, 218), tilted left+camera is orchid pink (218, 128, 218), and tilted right+camera is medium blue (37, 128, 218). Preserve flat planes, smooth curved surfaces, thin structures, and sharp orientation boundaries while stripping away all lighting, shadows, and textures.',
  anti_wall_drift:
    '[TASK: SURFACE_NORMAL_ESTIMATION] Generate a camera-space 3D surface normal map aligned 1:1 with every pixel of this image (+x right, +y up, +z toward viewer; R = (1 - nx)/2 * 255, G = (1 + ny)/2 * 255, B = (1 + nz)/2 * 255): camera-facing (+Z) is light blue (128, 128, 255), left-facing (-X) is pinkish red (255, 128, 128), right-facing (+X) is teal (0, 128, 128), upward-facing (+Y) is light green (128, 255, 128), downward-facing (-Y) is purple (128, 0, 128), tilted up+camera is pale cyan (128, 218, 218), tilted down+camera is indigo-violet (128, 37, 218), tilted left+camera is orchid pink (218, 128, 218), and tilted right+camera is medium blue (37, 128, 218). Surfaces facing directly toward the camera (+Z) must be solid, uniform light blue (128, 128, 255), not pink, purple, violet, or magenta. Strip away all lighting, shadows, and textures.',
};

const NORMAL_STEERING_SUFFIXES: Record<NormalSteeringMode, string> = {
  none: '',
  mirror_first_surface:
    'In the case of reflective surfaces (e.g. mirror, water surface), you will predict the surface normals of the first surface, even if it is reflective.',
  mirror_reflection:
    'In the case of reflections (e.g. through a mirror), you will not predict the surface normal of the mirror surface. You will instead estimate the surface normals of the object through the mirror.',
};

export function buildDepthPrompt(preset: DepthPromptPreset = 'scene_calibrated_strict', steering: DepthSteeringMode = 'none'): string {
  const suffix = DEPTH_STEERING_SUFFIXES[steering];
  return suffix ? `${DEPTH_PROMPTS[preset]} ${suffix}` : DEPTH_PROMPTS[preset];
}

export function buildNormalPrompt(preset: NormalPromptPreset = 'structural_9_anchor', steering: NormalSteeringMode = 'none'): string {
  const suffix = NORMAL_STEERING_SUFFIXES[steering];
  return suffix ? `${NORMAL_PROMPTS[preset]} ${suffix}` : NORMAL_PROMPTS[preset];
}

const HILBERT_CONTROLS: readonly [number, number, number][] = [
  [0, 0, 0], // Black (0.00 m)
  [1, 0, 0], // Red (0.80 m)
  [1, 1, 0], // Yellow (1.83 m)
  [0, 1, 0], // Green (3.23 m)
  [0, 1, 1], // Cyan (5.28 m)
  [0, 0, 1], // Blue (8.71 m)
  [1, 0, 1], // Magenta (16.46 m)
  [1, 1, 1], // White (infinity)
];

interface HilbertSemicircleGeometry {
  radius: number;
  starts: Float32Array;     // 7 * 3
  segLens: Float32Array;    // 7
  segDirs: Float32Array;    // 7 * 3
  arcCenters: Float32Array; // 6 * 3
  arcU: Float32Array;       // 6 * 3
  arcV: Float32Array;       // 6 * 3
  cumSegLens: Float32Array; // 7
  cumArcLens: Float32Array; // 6
}

function buildHilbertGeometry(cornerRadius: number): HilbertSemicircleGeometry {
  if (cornerRadius < 0 || cornerRadius > 0.5) {
    throw new RangeError(`cornerRadius must be in [0, 0.5], got ${cornerRadius}`);
  }
  const starts = new Float32Array(7 * 3);
  const ends = new Float32Array(7 * 3);
  const segUnitDirs = new Float32Array(7 * 3);
  const segLens = new Float32Array(7);
  const segDirs = new Float32Array(7 * 3);

  for (let i = 0; i < 7; i++) {
    const a = HILBERT_CONTROLS[i];
    const b = HILBERT_CONTROLS[i + 1];
    const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
    segUnitDirs[i * 3] = dx;
    segUnitDirs[i * 3 + 1] = dy;
    segUnitDirs[i * 3 + 2] = dz;

    const sOff = i > 0 ? cornerRadius : 0;
    const eOff = i < 6 ? cornerRadius : 0;
    starts[i * 3] = a[0] + sOff * dx;
    starts[i * 3 + 1] = a[1] + sOff * dy;
    starts[i * 3 + 2] = a[2] + sOff * dz;
    ends[i * 3] = b[0] - eOff * dx;
    ends[i * 3 + 1] = b[1] - eOff * dy;
    ends[i * 3 + 2] = b[2] - eOff * dz;

    const vx = ends[i * 3] - starts[i * 3];
    const vy = ends[i * 3 + 1] - starts[i * 3 + 1];
    const vz = ends[i * 3 + 2] - starts[i * 3 + 2];
    const len = Math.hypot(vx, vy, vz);
    segLens[i] = len;
    if (len > 0) {
      segDirs[i * 3] = vx / len;
      segDirs[i * 3 + 1] = vy / len;
      segDirs[i * 3 + 2] = vz / len;
    }
  }

  const arcCenters = new Float32Array(6 * 3);
  const arcU = new Float32Array(6 * 3);
  const arcV = new Float32Array(6 * 3);
  for (let i = 0; i < 6; i++) {
    const c = HILBERT_CONTROLS[i + 1];
    const inX = segUnitDirs[i * 3], inY = segUnitDirs[i * 3 + 1], inZ = segUnitDirs[i * 3 + 2];
    const outX = segUnitDirs[(i + 1) * 3], outY = segUnitDirs[(i + 1) * 3 + 1], outZ = segUnitDirs[(i + 1) * 3 + 2];
    arcU[i * 3] = -outX; arcU[i * 3 + 1] = -outY; arcU[i * 3 + 2] = -outZ;
    arcV[i * 3] = inX; arcV[i * 3 + 1] = inY; arcV[i * 3 + 2] = inZ;
    arcCenters[i * 3] = c[0] - cornerRadius * inX + cornerRadius * outX;
    arcCenters[i * 3 + 1] = c[1] - cornerRadius * inY + cornerRadius * outY;
    arcCenters[i * 3 + 2] = c[2] - cornerRadius * inZ + cornerRadius * outZ;
  }

  const cumSegLens = new Float32Array(7);
  const cumArcLens = new Float32Array(6);
  let acc = 0;
  for (let i = 0; i < 7; i++) {
    cumSegLens[i] = acc;
    acc += segLens[i];
    if (i < 6) {
      cumArcLens[i] = acc;
      acc += 2 * cornerRadius;
    }
  }

  return { radius: cornerRadius, starts, segLens, segDirs, arcCenters, arcU, arcV, cumSegLens, cumArcLens };
}

function projectSingleRgb(r: number, g: number, b: number, geom: HilbertSemicircleGeometry): [number, number] {
  const halfPi = Math.PI * 0.5;
  const twoPi = Math.PI * 2.0;
  const threeHalfPi = Math.PI * 1.5;
  let bestDist2 = Infinity;
  let bestW = 0;

  for (let i = 0; i < 7; i++) {
    const i3 = i * 3;
    const sx = geom.starts[i3], sy = geom.starts[i3 + 1], sz = geom.starts[i3 + 2];
    const dx = geom.segDirs[i3], dy = geom.segDirs[i3 + 1], dz = geom.segDirs[i3 + 2];
    let t = (r - sx) * dx + (g - sy) * dy + (b - sz) * dz;
    const maxLen = geom.segLens[i];
    if (t < 0) t = 0;
    else if (t > maxLen) t = maxLen;
    const px = sx + t * dx, py = sy + t * dy, pz = sz + t * dz;
    const dist2 = (r - px) ** 2 + (g - py) ** 2 + (b - pz) ** 2;
    if (dist2 < bestDist2) {
      bestDist2 = dist2;
      bestW = (geom.cumSegLens[i] + t) / 7.0;
    }
  }

  for (let i = 0; i < 6; i++) {
    const i3 = i * 3;
    const cx = r - geom.arcCenters[i3];
    const cy = g - geom.arcCenters[i3 + 1];
    const cz = b - geom.arcCenters[i3 + 2];
    const u = cx * geom.arcU[i3] + cy * geom.arcU[i3 + 1] + cz * geom.arcU[i3 + 2];
    const v = cx * geom.arcV[i3] + cy * geom.arcV[i3 + 1] + cz * geom.arcV[i3 + 2];
    const theta = Math.atan2(v, u);
    let bestTheta = theta;
    if (theta < 0 || theta > halfPi) {
      const d0 = Math.min(Math.abs(theta), Math.abs(theta - twoPi));
      const dPi2 = Math.min(Math.abs(theta - halfPi), Math.abs(theta + threeHalfPi));
      bestTheta = d0 < dPi2 ? 0 : halfPi;
    }
    const cosT = Math.cos(bestTheta);
    const sinT = Math.sin(bestTheta);
    const pu = geom.radius * cosT;
    const pv = geom.radius * sinT;
    const px = geom.arcCenters[i3] + pu * geom.arcU[i3] + pv * geom.arcV[i3];
    const py = geom.arcCenters[i3 + 1] + pu * geom.arcU[i3 + 1] + pv * geom.arcV[i3 + 1];
    const pz = geom.arcCenters[i3 + 2] + pu * geom.arcU[i3 + 2] + pv * geom.arcV[i3 + 2];
    const dist2 = (r - px) ** 2 + (g - py) ** 2 + (b - pz) ** 2;
    if (dist2 < bestDist2) {
      bestDist2 = dist2;
      const tArc = geom.radius * (1 + sinT - cosT);
      bestW = (geom.cumArcLens[i] + tArc) / 7.0;
    }
  }

  const clampedW = bestW < 0 ? 0 : bestW > 1 ? 1 : bestW;
  return [clampedW, Math.sqrt(Math.max(0, bestDist2))];
}

export function inverseBarronPowerTransform(wRel: number, scale = 0.3, p = -3.0): number {
  const wSafe = Math.min(Math.max(wRel, 0), 0.99999988);
  const exponent = 1.0 / (p + 1.0);
  const factor = -p / scale;
  return factor * (Math.pow(1.0 - wSafe, exponent) - 1.0);
}

export function forwardBarronPowerTransform(depthMeters: number, scale = 0.3, p = -3.0): number {
  const dSafe = Math.max(0, depthMeters);
  const factor = -p / scale;
  return 1.0 - Math.pow(1.0 + dSafe / factor, p + 1.0);
}

export interface DecodeHilbertDepthOptions {
  scale?: number;
  p?: number;
  depthScale?: number;
  cornerRadius?: number;
  clipMaxM?: number;
}

export interface DecodedHilbertDepth {
  depthMeters: Float32Array;
  wNorm: Float32Array;
  curveError: Float32Array;
  minMeters: number;
  maxMeters: number;
  p95Meters: number;
}

export function decodeHilbertDepth(
  rgbaOrRgb: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  opts: DecodeHilbertDepthOptions = {},
): DecodedHilbertDepth {
  const scale = opts.scale ?? 0.3;
  const p = opts.p ?? -3.0;
  const depthScale = opts.depthScale ?? 1.0;
  const cornerRadius = opts.cornerRadius ?? 10.0 / 255.0;
  const clipMaxM = opts.clipMaxM ?? 100.0 * depthScale;

  const n = width * height;
  const stride = rgbaOrRgb.length === n * 3 ? 3 : 4;
  const geom = buildHilbertGeometry(cornerRadius);

  const depthMeters = new Float32Array(n);
  const wNorm = new Float32Array(n);
  const curveError = new Float32Array(n);

  // Cache unique 24-bit colors -> index in lookup arrays for ~25x speedup on 1K/2K PNGs
  const lut = new Map<number, number>();
  const cacheD: number[] = [];
  const cacheW: number[] = [];
  const cacheE: number[] = [];

  let minMeters = Infinity;
  let maxMeters = 0;

  for (let i = 0; i < n; i++) {
    const off = i * stride;
    const r8 = rgbaOrRgb[off];
    const g8 = rgbaOrRgb[off + 1];
    const b8 = rgbaOrRgb[off + 2];
    const key = (r8 << 16) | (g8 << 8) | b8;
    let idx = lut.get(key);
    if (idx === undefined) {
      const [wVal, distVal] = projectSingleRgb(r8 / 255.0, g8 / 255.0, b8 / 255.0, geom);
      let dVal = inverseBarronPowerTransform(wVal, scale, p) * depthScale;
      if (dVal > clipMaxM) dVal = clipMaxM;
      if (dVal < 0) dVal = 0;
      idx = cacheD.length;
      lut.set(key, idx);
      cacheD.push(dVal);
      cacheW.push(wVal);
      cacheE.push(distVal);
    }
    const d = cacheD[idx];
    depthMeters[i] = d;
    wNorm[i] = cacheW[idx];
    curveError[i] = cacheE[idx];
    if (d < minMeters) minMeters = d;
    if (d > maxMeters) maxMeters = d;
  }

  // Approximate p95 via 256-bin histogram for O(N) zero-sort speed
  const hist = new Uint32Array(256);
  const span = Math.max(1e-4, maxMeters - minMeters);
  for (let i = 0; i < n; i++) {
    const bin = Math.min(255, Math.max(0, Math.floor(((depthMeters[i] - minMeters) / span) * 255)));
    hist[bin]++;
  }
  const target95 = Math.floor(n * 0.95);
  let cum = 0;
  let p95Meters = maxMeters;
  for (let b = 0; b < 256; b++) {
    cum += hist[b];
    if (cum >= target95) {
      p95Meters = minMeters + ((b + 0.5) / 256) * span;
      break;
    }
  }

  return { depthMeters, wNorm, curveError, minMeters, maxMeters, p95Meters };
}

/** Forward encoder for rounded-corner Hilbert RGB depth (for synthetic testing & visualization parity). */
export function encodeHilbertDepthRgb(
  depthMeters: Float32Array,
  opts: { scale?: number; p?: number; depthScale?: number; cornerRadius?: number } = {},
): Uint8Array {
  const scale = opts.scale ?? 0.3;
  const p = opts.p ?? -3.0;
  const depthScale = opts.depthScale ?? 1.0;
  const cornerRadius = opts.cornerRadius ?? 10.0 / 255.0;
  const geom = buildHilbertGeometry(cornerRadius);
  const out = new Uint8Array(depthMeters.length * 4);

  for (let i = 0; i < depthMeters.length; i++) {
    const w = Math.min(1, Math.max(0, forwardBarronPowerTransform(depthMeters[i] / depthScale, scale, p)));
    const s = w * 7.0;
    let r = 1, g = 1, b = 1;

    let matched = false;
    for (let k = 0; k < 7; k++) {
      const s0 = geom.cumSegLens[k];
      const s1 = s0 + geom.segLens[k];
      if (s >= s0 && (s <= s1 || k === 6 && s >= s1)) {
        const t = Math.min(geom.segLens[k], Math.max(0, s - s0));
        const k3 = k * 3;
        r = geom.starts[k3] + t * geom.segDirs[k3];
        g = geom.starts[k3 + 1] + t * geom.segDirs[k3 + 1];
        b = geom.starts[k3 + 2] + t * geom.segDirs[k3 + 2];
        matched = true;
        break;
      }
      if (k < 6) {
        const a0 = geom.cumArcLens[k];
        const a1 = a0 + 2 * geom.radius;
        if (s >= a0 && s <= a1) {
          // Invert tArc / r = 1 + sin(theta) - cos(theta) = 1 + sqrt(2) * sin(theta - pi/4)
          const ratio = (s - a0) / Math.max(1e-7, geom.radius) - 1.0;
          const sinArg = Math.min(1, Math.max(-1, ratio / Math.SQRT2));
          const theta = Math.min(Math.PI * 0.5, Math.max(0, Math.asin(sinArg) + Math.PI * 0.25));
          const pu = geom.radius * Math.cos(theta);
          const pv = geom.radius * Math.sin(theta);
          const k3 = k * 3;
          r = geom.arcCenters[k3] + pu * geom.arcU[k3] + pv * geom.arcV[k3];
          g = geom.arcCenters[k3 + 1] + pu * geom.arcU[k3 + 1] + pv * geom.arcV[k3 + 1];
          b = geom.arcCenters[k3 + 2] + pu * geom.arcU[k3 + 2] + pv * geom.arcV[k3 + 2];
          matched = true;
          break;
        }
      }
    }
    if (!matched) {
      r = 1; g = 1; b = 1;
    }
    out[i * 4] = Math.round(Math.min(1, Math.max(0, r)) * 255);
    out[i * 4 + 1] = Math.round(Math.min(1, Math.max(0, g)) * 255);
    out[i * 4 + 2] = Math.round(Math.min(1, Math.max(0, b)) * 255);
    out[i * 4 + 3] = 255;
  }
  return out;
}

export interface DecodedSurfaceNormals {
  /** OpenGL right-handed camera-space unit normals (+X right, +Y up, +Z toward viewer). */
  normals: Float32Array;
  validMask: Uint8Array;
  unitNormFrac: number;
  validFrac: number;
  isDegenerate: boolean;
}

export function decodeSurfaceNormals(
  rgbaOrRgb: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  convention: 'opengl' | 'opencv' | 'raw' = 'opengl',
): DecodedSurfaceNormals {
  const n = width * height;
  const stride = rgbaOrRgb.length === n * 3 ? 3 : 4;
  const normals = new Float32Array(n * 3);
  const validMask = new Uint8Array(n);

  let unitHits = 0;
  let validHits = 0;

  for (let i = 0; i < n; i++) {
    const off = i * stride;
    const rx = (rgbaOrRgb[off] / 255.0) * 2.0 - 1.0;
    const ry = (rgbaOrRgb[off + 1] / 255.0) * 2.0 - 1.0;
    const rz = (rgbaOrRgb[off + 2] / 255.0) * 2.0 - 1.0;
    const len = Math.hypot(rx, ry, rz);
    if (Math.abs(len - 1.0) < 0.22) unitHits++;
    const isValid = len >= 0.45 && len <= 1.35;
    if (isValid) {
      validMask[i] = 1;
      validHits++;
    }
    const inv = len > 1e-6 ? 1.0 / len : 0.0;
    let ux = len > 1e-6 ? rx * inv : 0.0;
    let uy = len > 1e-6 ? ry * inv : 0.0;
    let uz = len > 1e-6 ? rz * inv : 1.0;

    if (convention === 'opengl') {
      ux = -ux;
    } else if (convention === 'opencv') {
      ux = -ux;
      uy = -uy;
      uz = -uz;
    }
    // Clamp severe backward-facing noisy outliers in camera space so grazing rays stay well-posed
    if (convention === 'opengl' && uz < -0.15) {
      uz = 0.05;
      const n2 = Math.hypot(ux, uy, uz) || 1;
      ux /= n2; uy /= n2; uz /= n2;
    }
    normals[i * 3] = ux;
    normals[i * 3 + 1] = uy;
    normals[i * 3 + 2] = uz;
  }

  const unitNormFrac = n > 0 ? unitHits / n : 0;
  const validFrac = n > 0 ? validHits / n : 0;
  return {
    normals,
    validMask,
    unitNormFrac,
    validFrac,
    isDegenerate: unitNormFrac < 0.35,
  };
}
