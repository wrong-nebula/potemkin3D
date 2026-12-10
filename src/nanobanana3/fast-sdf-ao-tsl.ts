// SPDX-License-Identifier: Apache-2.0
// Unified Three.js WebGPU + TSL Material Compositor combining:
//  1. `wrong-nebula/radiant` (Zero-bake 1/2/3-Bounce Order-1 SH SE(3) Form-Factor Transformer GI)
//  2. `wrong-nebula/Fast-SDF-AO` (16-bin SAH + 1-Lipschitz FP16 3D SDF `createSDFAONode` + Jimenez Multi-Bounce Colored AO + Dynamic Orb Contact AO)

import * as THREE from 'three/webgpu';
import {
  Fn,
  clamp,
  dot,
  float,
  fract,
  length,
  max,
  min,
  mix,
  normalMap,
  normalWorld,
  positionWorld,
  sin,
  smoothstep,
  texture,
  texture3D,
  uniform,
  uv,
  vec3,
} from 'three/tsl';
import { bakeFastSdf, type BakeFastSdfOptions, type FastSdfVolume } from '../core/fast-sdf-ao.ts';
import type { RadiantComputeEngine } from './radiant/RadiantComputeEngine.ts';
import {
  buildRadiantGINode,
  type RadiantGIObjectHandle,
  type RadiantGIUniforms,
} from './radiant/radiantGINode.ts';

export interface BakedSdf3DField {
  volume: FastSdfVolume;
  texture3d: THREE.Data3DTexture;
}

/**
 * Bakes a 1-Lipschitz hierarchical 3D distance field on `geometry` via `wrong-nebula/Fast-SDF-AO`
 * and uploads it as a hardware-trilinear-filtered FP16 (`r16float`) 3D texture for Three.js TSL.
 */
export function bakeSceneFastSdfTexture(
  geometry: THREE.BufferGeometry,
  opts: BakeFastSdfOptions = { maxRes: 72, reach: 1.35, signed: false },
): BakedSdf3DField {
  const volume = bakeFastSdf(geometry, opts);
  const [rx, ry, rz] = volume.dims;
  const tex = new THREE.Data3DTexture(volume.f16, rx, ry, rz);
  tex.format = THREE.RedFormat;
  tex.type = THREE.HalfFloatType;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.wrapR = THREE.ClampToEdgeWrapping;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  return { volume, texture3d: tex };
}

function volumeToTexture(volume: FastSdfVolume): BakedSdf3DField {
  const [rx, ry, rz] = volume.dims;
  const tex = new THREE.Data3DTexture(volume.f16, rx, ry, rz);
  tex.format = THREE.RedFormat;
  tex.type = THREE.HalfFloatType;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.wrapR = THREE.ClampToEdgeWrapping;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  return { volume, texture3d: tex };
}

let sdfWorker: Worker | null | undefined;
let sdfJobId = 0;
const sdfJobs = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

function getSdfWorker(): Worker | null {
  if (sdfWorker !== undefined) return sdfWorker;
  try {
    if (typeof Worker === 'undefined') throw new Error('no Worker');
    sdfWorker = new Worker(new URL('./sdf-worker.ts', import.meta.url), { type: 'module' });
    sdfWorker.onmessage = (ev: MessageEvent<{ id: number; error?: string } & Record<string, unknown>>) => {
      const job = sdfJobs.get(ev.data.id);
      if (!job) return;
      sdfJobs.delete(ev.data.id);
      if (ev.data.error) job.reject(new Error(ev.data.error));
      else job.resolve(ev.data);
    };
    sdfWorker.onerror = () => {
      for (const job of sdfJobs.values()) job.reject(new Error('SDF worker crashed'));
      sdfJobs.clear();
      sdfWorker = null;
    };
  } catch {
    sdfWorker = null;
  }
  return sdfWorker;
}

export interface OffThreadPerceptionOutput {
  depthMeters: Float32Array;
  pcPositions: Float32Array;
  pcColors: Float32Array;
}

/**
 * Runs Hilbert RGB depth decode, 9-anchor normal decode, normal-depth Poisson integration, and
 * metric point cloud back-projection off the main thread so the 60fps intro never stalls.
 */
export async function prepPerceptionOffThread(args: {
  photoRgba: Uint8ClampedArray;
  photoW: number;
  photoH: number;
  depthRgba: Uint8ClampedArray;
  depthW: number;
  depthH: number;
  normRgba: Uint8ClampedArray;
  normW: number;
  normH: number;
  gridW: number;
  gridH: number;
  fovYDeg: number;
}): Promise<OffThreadPerceptionOutput | null> {
  const worker = getSdfWorker();
  if (!worker) return null;
  try {
    // Copy buffers so caller textures/canvases remain intact while transferring zero-copy into the worker
    const photoCopy = new Uint8ClampedArray(args.photoRgba);
    const depthCopy = new Uint8ClampedArray(args.depthRgba);
    const normCopy = new Uint8ClampedArray(args.normRgba);
    const res = (await new Promise<unknown>((resolve, reject) => {
      const id = ++sdfJobId;
      sdfJobs.set(id, { resolve, reject });
      worker.postMessage(
        {
          type: 'prepPerception',
          id,
          photoRgba: photoCopy,
          photoW: args.photoW,
          photoH: args.photoH,
          depthRgba: depthCopy,
          depthW: args.depthW,
          depthH: args.depthH,
          normRgba: normCopy,
          normW: args.normW,
          normH: args.normH,
          gridW: args.gridW,
          gridH: args.gridH,
          fovYDeg: args.fovYDeg,
        },
        [photoCopy.buffer, depthCopy.buffer, normCopy.buffer],
      );
    })) as OffThreadPerceptionOutput;
    return res;
  } catch {
    return null;
  }
}

/**
 * Same bake as {@link bakeSceneFastSdfTexture}, but runs `bakeFastSdf` in a module Web Worker so the main
 * thread (and the Nano Banana 3 intro animation) never stalls. Falls back to the synchronous path.
 */
export async function bakeSceneFastSdfTextureAsync(
  geometry: THREE.BufferGeometry,
  opts: BakeFastSdfOptions = { maxRes: 72, reach: 1.35, signed: false },
): Promise<BakedSdf3DField> {
  const worker = getSdfWorker();
  if (!worker) return bakeSceneFastSdfTexture(geometry, opts);
  const posAttr = geometry.getAttribute('position');
  const positions = new Float32Array(posAttr.count * 3);
  for (let i = 0; i < posAttr.count; i++) {
    positions[i * 3] = posAttr.getX(i);
    positions[i * 3 + 1] = posAttr.getY(i);
    positions[i * 3 + 2] = posAttr.getZ(i);
  }
  const idx = geometry.getIndex();
  const index = idx ? Uint32Array.from(idx.array as ArrayLike<number>) : null;
  try {
    const res = (await new Promise<unknown>((resolve, reject) => {
      const id = ++sdfJobId;
      sdfJobs.set(id, { resolve, reject });
      worker.postMessage(
        { type: 'bakeSdf', id, positions, index, opts },
        index ? [positions.buffer, index.buffer] : [positions.buffer],
      );
    })) as { volume: FastSdfVolume };
    return volumeToTexture(res.volume);
  } catch {
    return bakeSceneFastSdfTexture(geometry, opts);
  }
}

export function createFastSdfAOUniforms(volume?: FastSdfVolume) {
  const lo = volume?.lo ?? [-10, -10, -20];
  const sp = volume?.span ?? [20, 20, 25];
  return {
    sdfMin: uniform(new THREE.Vector3(lo[0], lo[1], lo[2])),
    sdfInvSpan: uniform(new THREE.Vector3(1 / sp[0], 1 / sp[1], 1 / sp[2])),
    aoRadius: uniform(1.18, 'float'),
    aoIntensity: uniform(1.0, 'float'),
    dynOrbPos: uniform(new THREE.Vector3(0.0, 0.8, -3.2)),
    dynOrbRadius: uniform(0.24, 'float'),
    /**
     * Unified render diagnostic mode:
     *  0 = Full RADIANT Multi-Bounce GI + Fast-SDF-AO
     *  1 = Direct Light + Fast-SDF-AO Only (GI off)
     *  2 = RADIANT Indirect GI Bounce Only
     *  3 = Fast-SDF-AO Occlusion Field Mask Only
     *  4 = Split-Screen Wipe (Left = Direct Unoccluded, Right = Full RADIANT GI + Fast-SDF-AO)
     */
    renderMode: uniform(0.0, 'float'),
    splitX: uniform(0.5, 'float'),
    /**
     * Spatial point-cloud -> Potemkin 3D fusion front (0 = mesh fully dissolved, 1 = fully solid).
     * Surfaces materialise near -> far from `revealOrigin` with a soft glowing crest.
     */
    meshReveal: uniform(1.0, 'float'),
    revealOrigin: uniform(new THREE.Vector3(0, 1.6, 3.5)),
    revealMinD: uniform(1.5, 'float'),
    revealInvSpan: uniform(0.1, 'float'),
    revealGlow: uniform(0.0, 'float'),
  };
}

/** Shared normalised fusion-front field: returns `{ zNorm, front }` at the current fragment / point. */
export function revealFrontNodes(u: FastSdfAOUniforms) {
  const dist = length(positionWorld.sub(u.revealOrigin));
  // Tiny world-space jitter so the dissolve edge reads as fused material, not a ruler-straight wipe.
  const jitter = fract(sin(dot(positionWorld.mul(3.7), vec3(12.9898, 78.233, 37.719))).mul(43758.5453)).sub(0.5).mul(0.035);
  const zNorm = clamp(dist.sub(u.revealMinD).mul(u.revealInvSpan).add(jitter), 0.0, 1.0);
  const front = u.meshReveal.mul(1.3).sub(0.15);
  return { zNorm, front };
}

export type FastSdfAOUniforms = ReturnType<typeof createFastSdfAOUniforms>;

export function syncFastSdfUniformsFromVolume(u: FastSdfAOUniforms, volume: FastSdfVolume): void {
  (u.sdfMin.value as THREE.Vector3).set(volume.lo[0], volume.lo[1], volume.lo[2]);
  (u.sdfInvSpan.value as THREE.Vector3).set(1 / volume.span[0], 1 / volume.span[1], 1 / volume.span[2]);
}

/**
 * Ported from `wrong-nebula/Fast-SDF-AO/src/tsl.js`:
 * 4-tap world-space 3D SDF ambient occlusion + dynamic analytic orb distance min-union +
 * Jimenez 2016 Multi-Bounce Colored AO polynomial.
 */
export function buildFastSdfAOTslNodes(
  sdfTex: THREE.Data3DTexture,
  aoUniforms: FastSdfAOUniforms,
) {
  const sampleWorldSdf = (pos: any) => {
    const uvw = pos.sub(aoUniforms.sdfMin).mul(aoUniforms.sdfInvSpan);
    const inBounds = uvw.x.greaterThanEqual(0.0)
      .and(uvw.y.greaterThanEqual(0.0))
      .and(uvw.z.greaterThanEqual(0.0))
      .and(uvw.x.lessThanEqual(1.0))
      .and(uvw.y.lessThanEqual(1.0))
      .and(uvw.z.lessThanEqual(1.0));
    const staticD = inBounds.select(
      texture3D(sdfTex, clamp(uvw, vec3(0.0), vec3(1.0))).r,
      float(1e4),
    );
    const orbD = length(pos.sub(aoUniforms.dynOrbPos)).sub(aoUniforms.dynOrbRadius);
    return min(staticD, max(orbD, float(0.0)));
  };

  const evalScalarAO = Fn(() => {
    const p = positionWorld;
    const n = normalWorld.normalize();
    const rad = max(aoUniforms.aoRadius, float(0.15));

    const r0 = rad.mul(0.142857);
    const r1 = rad.mul(0.428571);
    const r2 = rad.mul(0.714286);
    const r3 = rad;

    const d0 = sampleWorldSdf(p.add(n.mul(r0)));
    const d1 = sampleWorldSdf(p.add(n.mul(r1)));
    const d2 = sampleWorldSdf(p.add(n.mul(r2)));
    const d3 = sampleWorldSdf(p.add(n.mul(r3)));

    const bias = float(0.042);
    const o0 = clamp(r0.sub(d0).sub(bias).div(r0), 0.0, 1.0);
    const o1 = clamp(r1.sub(d1).sub(bias).div(r1), 0.0, 1.0);
    const o2 = clamp(r2.sub(d2).sub(bias).div(r2), 0.0, 1.0);
    const o3 = clamp(r3.sub(d3).sub(bias).div(r3), 0.0, 1.0);

    const weighted = o0.mul(1.0)
      .add(o1.mul(0.816667))
      .add(o2.mul(0.633333))
      .add(o3.mul(0.45));

    const rawAo = clamp(float(1.0).sub(weighted.mul(0.84 / 2.9)), 0.24, 1.0);
    return clamp(mix(float(1.0), rawAo, aoUniforms.aoIntensity), 0.22, 1.0);
  });

  // Jimenez 2016 Multi-Bounce Colored AO polynomial
  const evalMultiBounceColoredAO = (ao: any, albedo: any) => {
    const a = albedo.mul(2.0404).sub(0.3324);
    const b = albedo.mul(-4.7951).add(0.6417);
    const c = albedo.mul(2.7552).add(0.6903);
    const poly = a.mul(ao).add(b).mul(ao).add(c).mul(ao);
    return max(vec3(ao), poly);
  };

  return { evalScalarAO, evalMultiBounceColoredAO };
}

/**
 * Attaches BOTH `wrong-nebula/radiant` (1/2/3-Bounce Order-1 SH GI) AND `wrong-nebula/Fast-SDF-AO`
 * (`aoNode` + Jimenez Colored Multi-Bounce indirect GI occlusion) to a Three.js `MeshStandardNodeMaterial`.
 */
export function applyRadiantAndFastSdfAO(
  material: THREE.MeshStandardNodeMaterial,
  radiantEngine: RadiantComputeEngine,
  objectId: number,
  giUniforms: RadiantGIUniforms,
  sdfTex: THREE.Data3DTexture,
  aoUniforms: FastSdfAOUniforms,
  options?: { isEmitter?: boolean; patchStart?: number; patchCount?: number; tileMicroGlaze?: boolean },
): THREE.MeshStandardNodeMaterial {
  const roughVal = typeof material.roughness === 'number' ? material.roughness : 0.76;
  const metalVal = typeof material.metalness === 'number' ? material.metalness : 0.04;

  const { evalBilateralSH, objRow, patchStart, patchCount } = buildRadiantGINode(
    radiantEngine,
    objectId,
    giUniforms,
    roughVal,
    metalVal,
  );
  if (options?.patchStart !== undefined) patchStart.value = options.patchStart;
  if (options?.patchCount !== undefined) patchCount.value = options.patchCount;
  const isEmitter = options?.isEmitter ?? false;

  const { evalScalarAO, evalMultiBounceColoredAO } = buildFastSdfAOTslNodes(sdfTex, aoUniforms);

  const baseColor = material.color.clone();
  const baseAlbedoScalar = uniform(new THREE.Vector3(baseColor.r, baseColor.g, baseColor.b));
  const albedoMap = material.map;
  const ormSource = material.roughnessMap ?? material.aoMap ?? null;
  const normalSource = material.normalMap ?? null;
  const hasMetalMap = Boolean(material.metalnessMap);
  const nScale = material.normalScale ? material.normalScale.clone() : new THREE.Vector2(1, 1);
  const normalScaleU = uniform(new THREE.Vector2(nScale.x, nScale.y));

  // One shared TextureNode per map: lazy 4K upgrades swap `.value` in place (zero shader recompile!).
  const albedoTexNode = albedoMap ? texture(albedoMap, uv()) : null;
  const ormTexNode = ormSource ? texture(ormSource, uv()) : null;
  const normalTexNode = normalSource ? texture(normalSource, uv()) : null;
  const { zNorm: revealZ, front: revealFront } = revealFrontNodes(aoUniforms);
  const baseEmissive = uniform(
    material.emissive
      ? new THREE.Vector3(
          material.emissive.r * material.emissiveIntensity,
          material.emissive.g * material.emissiveIntensity,
          material.emissive.b * material.emissiveIntensity,
        )
      : new THREE.Vector3(0, 0, 0),
  );
  const metalF = uniform(metalVal, 'float');

  // Evaluate 4-tap 3D Fast-SDF-AO ONCE per fragment (shared across aoNode & emissiveNode — 2x fewer 3D texture fetches!)
  const sharedScalarAo = evalScalarAO();
  const baseTexNode = albedoTexNode
    ? baseAlbedoScalar.mul(albedoTexNode.rgb)
    : baseAlbedoScalar;

  // Spatial fusion mask (1 behind reveal front, 0 ahead of reveal front) — ZERO `discard` / `alphaTest`!
  // Keeps Apple Silicon TBDR Hardware HSR / Early-Z 100% active on every steady-state frame (3-4x less overdraw!).
  const revealMask = float(1.0).sub(smoothstep(revealFront.sub(0.03), revealFront.add(0.03), revealZ));
  const crestGlow = float(1.0)
    .sub(smoothstep(float(0.0), float(0.05), revealZ.sub(revealFront).abs()))
    .mul(aoUniforms.revealGlow);
  const crestRgb = vec3(0.62, 0.78, 1.0).mul(crestGlow.mul(1.6));

  // 1. Direct/Ambient slot AO via Fast-SDF-AO x baked ORM occlusion
  material.aoNode = ormTexNode ? sharedScalarAo.mul(mix(float(1.0), ormTexNode.r, 0.85)) : sharedScalarAo;

  // 2. Base albedo gated cleanly by spatial reveal mask (darkens ahead of wave without fragment discard!)
  material.colorNode = baseTexNode.mul(revealMask);

  // 3. RADIANT Order-1 SH Indirect Bounce + Jimenez Colored Fast-SDF-AO cavity modulation
  const giEmissiveFn = Fn(() => {
    if (isEmitter) return baseEmissive.mul(revealMask).add(crestRgb);

    const sh = evalBilateralSH();
    const lumaW = vec3(0.2126, 0.7152, 0.0722);
    const diffY = dot(sh.diffIrr, lumaW);
    const specY = dot(sh.specIrr, lumaW);
    const satDiff = max(mix(vec3(diffY, diffY, diffY), sh.diffIrr, giUniforms.giSaturation), vec3(0.0));
    const satSpec = max(mix(vec3(specY, specY, specY), sh.specIrr, giUniforms.giSaturation), vec3(0.0));

    const indirectDiff = satDiff.mul(giUniforms.giIntensity);
    const indirectSpec = satSpec.mul(giUniforms.giIntensity);

    const fragAlbedo = baseTexNode;
    const coloredAo = evalMultiBounceColoredAO(sharedScalarAo, fragAlbedo);
    const specAo = clamp(sharedScalarAo.mul(sharedScalarAo).mul(0.85).add(0.15), 0.0, 1.0);

    const f0 = mix(vec3(0.04, 0.04, 0.04), fragAlbedo, metalF);
    const diffuseBounce = fragAlbedo
      .mul(float(1.0).sub(metalF.mul(0.65)))
      .mul(indirectDiff)
      .mul(coloredAo);
    const glossyBounce = f0
      .mul(indirectSpec)
      .add(fragAlbedo.mul(metalF.mul(0.35)).mul(indirectDiff))
      .mul(specAo);
    const totalBounce = diffuseBounce.add(glossyBounce);

    return baseEmissive.add(totalBounce).mul(revealMask).add(crestRgb);
  });

  material.emissiveNode = giEmissiveFn();

  if (ormTexNode) {
    material.roughnessNode = ormTexNode.g;
    if (hasMetalMap) material.metalnessNode = ormTexNode.b;
    material.roughnessMap = null;
    material.metalnessMap = null;
    material.aoMap = null;
  } else if (options?.tileMicroGlaze) {
    const tileP = positionWorld.mul(10.0);
    const gx = fract(tileP.x);
    const gy = fract(tileP.y);
    const gz = fract(tileP.z);
    const jointX = min(smoothstep(0.0, 0.055, gx), float(1.0).sub(smoothstep(0.945, 1.0, gx)));
    const jointY = min(smoothstep(0.0, 0.055, gy), float(1.0).sub(smoothstep(0.945, 1.0, gy)));
    const jointZ = min(smoothstep(0.0, 0.055, gz), float(1.0).sub(smoothstep(0.945, 1.0, gz)));
    const tileFace = jointX.mul(jointY).mul(jointZ);
    material.roughnessNode = mix(float(0.76), float(roughVal), tileFace);
  }

  if (normalTexNode) {
    material.normalNode = normalMap(normalTexNode, normalScaleU);
    material.normalMap = null;
  }

  material.userData.texNodes = { map: albedoTexNode, normal: normalTexNode, orm: ormTexNode };
  material.userData.radiantGI = {
    objRow,
    patchStart,
    patchCount,
    baseAlbedoScalar,
  } as RadiantGIObjectHandle;
  material.needsUpdate = true;
  return material;
}
