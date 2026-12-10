// SPDX-License-Identifier: Apache-2.0
// Potemkin 3D x Nano Banana 3 — Minimal Selen Seeing Space + Emil Kowalski Micro-Animations:
//   01 First View -> 02 Depth -> 03 Normals -> 04 Point Cloud -> 05 Potemkin 3D
// Full-bleed Three.js WebGPU/TSL + `wrong-nebula/radiant` (1/2/3-Bounce GI) +
// `wrong-nebula/Fast-SDF-AO` (1-Lipschitz FP16 3D SDF AO) + `wrong-nebula/jolteon` (Pure-Rust WASM Worker).

import * as THREE from 'three/webgpu';
import {
  Fn,
  attribute,
  clamp,
  dot,
  float,
  fwidth,
  max,
  min,
  mix,
  normalView,
  normalWorld,
  pass,
  positionView,
  positionWorld,
  pow,
  reflector,
  smoothstep,
  texture,
  uniform,
  uv,
  vec2,
  vec3,
} from 'three/tsl';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { fastBokehDof } from './fast-dof.ts';
import {
  applyRadiantAndFastSdfAO,
  bakeSceneFastSdfTextureAsync,
  createFastSdfAOUniforms,
  prepPerceptionOffThread,
  revealFrontNodes,
  syncFastSdfUniformsFromVolume,
  type BakedSdf3DField,
} from './fast-sdf-ao-tsl.ts';
import { NanoBananaGenerationIntro, type GenCardImageRect, type GenIntroPhase } from './gen-intro.ts';
import { decodeHilbertDepth, decodeSurfaceNormals } from './perception.ts';
import { RadiantComputeEngine } from './radiant/RadiantComputeEngine.ts';
import {
  sampleMeshMultiLOD,
  selectObjectLOD,
  writeWorldTokens,
  type LocalObjectTokens,
} from './radiant/patchSampler.ts';
import { createRadiantGIUniforms } from './radiant/radiantGINode.ts';
import { TOKEN_STRIDE } from './radiant/shMath.ts';
import { buildPointCloudData, integrateNormalDepth } from './reconstruct.ts';

const BASE_URL = (import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? '/';
const RADIANT_WEIGHTS_URL = `${BASE_URL}nanobanana3/weights/radiant_gi_q8.bin`;

export type StageIndex = 1 | 2 | 3 | 4 | 5;
type CamPresetId = 'hero' | 'left' | 'right' | 'walk';

export interface CameraViewPreset {
  pos: [number, number, number];
  target: [number, number, number];
  fovYDeg: number;
}

export interface BakedShowcaseManifest {
  id: string;
  title: string;
  subtitle: string;
  sceneBrief: string;
  createdAt: string;
  fovYDeg: number;
  pointCloudGridW: number;
  pointCloudGridH: number;
  photoWidth: number;
  photoHeight: number;
  envPreset: 'arch_overcast' | 'clear_day_sky' | 'golden_hour_sky';
  sunAzDeg: number;
  sunElDeg: number;
  orbPos: [number, number, number];
  cameras: Record<CamPresetId, CameraViewPreset>;
  metrics: {
    minDepthMeters: number;
    p95DepthMeters: number;
    maxDepthMeters: number;
    normalUnitFrac: number;
    potemkinTriangles: number;
    potemkinParts: number;
    jolteonStrictPass: boolean;
    totalElapsedMs: number;
  };
  files: {
    photo: string;
    depthHilbert: string;
    normalsRgb: string;
    viewLeft: string;
    viewRight: string;
    atlasPreview: string;
    potemkinGlb: string;
  };
}

const STEP_CAPTIONS: Record<StageIndex, string> = {
  1: 'Initial 4:3 scene view · orbit to inspect unseen occlusion zones',
  2: 'Hilbert RGB metric depth · Barron Power Transform (0.3, −3)',
  3: '9-anchor camera-space 3D surface normals (+X, +Y, +Z)',
  4: 'Back-projected metric 3D point cloud · Screened-Poisson refined',
  5: 'Watertight multi-view 3D · RADIANT 3-bounce GI + Fast-SDF-AO',
};

const STORY_STEP_COPY: Record<StageIndex, string> = {
  1: 'Nano Banana 3 generated this first 2D view',
  2: 'Predicting metric depth (in meters) from that single frame',
  3: 'Predicting 3D surface normals on the same frame',
  4: 'Back-projecting metric depth into a 3D point cloud',
  5: 'Refined into watertight 3D · live 3-bounce RADIANT GI',
};

const SCENE_PROMPTS: Record<string, string> = {
  sento_bathhouse:
    'Traditional Kyoto sento bathhouse hall with glazed ceramic tiles, cypress cold plunge tub, warm glass globe lamps, and a panoramic Mount Fuji mural',
  luxor_temple:
    'Monumental Egyptian sandstone papyrus columns flanking a sunlit Luxor courtyard aisle toward an inner sanctuary portal under warm golden skylight',
};

const BASE_HEMI_INTENSITY = 0.92;
const BASE_SUN_INTENSITY = 1.32;
const BASE_ORB_INTENSITY = 3.6;

/** Post-generation 5-step 2D -> 3D build-up timeline (seconds after the 4:3 card handoff). */
const TOUR_T = {
  morphEnd: 1.35,
  depth: 2.15,
  normals: 4.25,
  points: 6.35,
  potemkin: 9.25,
  fusionDur: 2.35,
  end: 15.2,
} as const;

/** Resolve the glTF material index for a parsed Three.js material (used for multi-page 4K swaps). */
function rawMaterialIndex(
  gltf: { parser?: { associations?: Map<unknown, { materials?: number }> } },
  mat: THREE.Material | null | undefined,
  fallbackIdx: number,
): number {
  const assoc = mat ? gltf.parser?.associations?.get(mat) : undefined;
  return typeof assoc?.materials === 'number' ? assoc.materials : fallbackIdx;
}

function createSkyUniforms() {
  return {
    zenith: uniform(new THREE.Vector3(0.80, 0.85, 0.91)),
    horizon: uniform(new THREE.Vector3(0.93, 0.92, 0.89)),
    ground: uniform(new THREE.Vector3(0.18, 0.20, 0.22)),
    sunDir: uniform(new THREE.Vector3(0.4, 0.72, 0.56).normalize()),
    sunGlow: uniform(0.12, 'float'),
  };
}

type SkyUniforms = ReturnType<typeof createSkyUniforms>;

/**
 * Physical Sky / Overcast Lantern Dome rendered behind Stage 05 Potemkin 3D so open ceiling skylights
 * (Sento Bathhouse) and roofless colonnades (Luxor Temple) show natural sky instead of black holes.
 */
function createSkyDome(skyUniforms: SkyUniforms): THREE.Mesh {
  const geo = new THREE.SphereGeometry(92, 32, 18);
  const mat = new THREE.MeshBasicNodeMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    toneMapped: false,
  });
  const skyFn = Fn(() => {
    const dir = positionWorld.normalize();
    const h = clamp(dir.y, 0.0, 1.0);
    const upper = mix(skyUniforms.horizon, skyUniforms.zenith, pow(h, float(0.52)));
    const full = mix(skyUniforms.ground, upper, smoothstep(float(-0.08), float(0.06), dir.y));
    const sunDot = max(dot(dir, skyUniforms.sunDir), float(0.0));
    const halo = pow(sunDot, float(18.0)).mul(0.28).add(pow(sunDot, float(180.0)).mul(0.85)).mul(skyUniforms.sunGlow);
    return full.add(vec3(1.0, 0.93, 0.80).mul(halo));
  });
  mat.colorNode = skyFn();
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'potemkin_sky_dome';
  mesh.frustumCulled = false;
  mesh.visible = false;
  return mesh;
}

/** Yield the main thread for one task so rAF-driven animation (the intro) keeps its frame cadence. */
function yieldToMain(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

interface SceneCriticalAssets {
  token: number;
  sceneId: string;
  base: string;
  manifest: BakedShowcaseManifest;
  photo: LoadedImagePixels;
  depthBlobP: Promise<Blob>;
  normBlobP: Promise<Blob>;
  glbP: Promise<ArrayBuffer>;
}

interface HiResTexManifest {
  pages: { material: number | 'all'; base: string; normal?: string; orm?: string; size: number }[];
}

type TexNodeRef = { value: THREE.Texture } | null;

interface LoadedImagePixels {
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
  tex: THREE.Texture;
  canvas: HTMLCanvasElement;
}

async function decodeBlobToPixelsAndTexture(blob: Blob, srgb: boolean): Promise<LoadedImagePixels> {
  const bmp = await createImageBitmap(blob, {
    colorSpaceConversion: 'none',
    premultiplyAlpha: 'none',
  });
  const canvas = document.createElement('canvas');
  canvas.width = bmp.width;
  canvas.height = bmp.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('2D canvas unavailable');
  ctx.drawImage(bmp, 0, 0);
  const imgData = ctx.getImageData(0, 0, bmp.width, bmp.height);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;

  return { width: bmp.width, height: bmp.height, rgba: imgData.data, tex, canvas };
}

async function loadImagePixelsAndTexture(url: string, srgb: boolean): Promise<LoadedImagePixels> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch ${url} (${res.status})`);
  return decodeBlobToPixelsAndTexture(await res.blob(), srgb);
}

function computeCameraBasis(cam: CameraViewPreset) {
  const fwd = new THREE.Vector3(
    cam.target[0] - cam.pos[0],
    cam.target[1] - cam.pos[1],
    cam.target[2] - cam.pos[2],
  ).normalize();
  const right = new THREE.Vector3().crossVectors(fwd, new THREE.Vector3(0, 1, 0)).normalize();
  const up = new THREE.Vector3().crossVectors(right, fwd).normalize();
  const tanHalfY = Math.tan(((cam.fovYDeg * Math.PI) / 180) * 0.5);
  const tanHalfX = tanHalfY * (4 / 3);
  return {
    pos: new THREE.Vector3(...cam.pos),
    fwd,
    right,
    up,
    tanHalfX,
    tanHalfY,
  };
}

function transformPointCloudToWorld(localPositions: Float32Array, heroCam: CameraViewPreset): Float32Array {
  const { pos, right, up, fwd } = computeCameraBasis(heroCam);
  const out = new Float32Array(localPositions.length);
  for (let i = 0; i < localPositions.length; i += 3) {
    const lx = localPositions[i];
    const ly = localPositions[i + 1];
    const lz = localPositions[i + 2];
    out[i] = pos.x + right.x * lx + up.x * ly - fwd.x * lz;
    out[i + 1] = pos.y + right.y * lx + up.y * ly - fwd.y * lz;
    out[i + 2] = pos.z + right.z * lx + up.z * ly - fwd.z * lz;
  }
  return out;
}

function createHeroProjectionUniforms() {
  return {
    heroPos: uniform(new THREE.Vector3(0, 1.6, 3.5)),
    heroRight: uniform(new THREE.Vector3(1, 0, 0)),
    heroUp: uniform(new THREE.Vector3(0, 1, 0)),
    heroFwd: uniform(new THREE.Vector3(0, 0, -1)),
    tanHalfX: uniform(0.68, 'float'),
    tanHalfY: uniform(0.51, 'float'),
    camDisplace: uniform(0.0, 'float'),
  };
}

type HeroProjectionUniforms = ReturnType<typeof createHeroProjectionUniforms>;

function createPerceptionWaveUniforms() {
  const bg = new THREE.Color(0x0c0e13);
  return {
    progress12: uniform(0.0, 'float'),
    progress23: uniform(0.0, 'float'),
    scanGlow: uniform(0.0, 'float'),
    minDepthM: uniform(1.8, 'float'),
    invSpanDepthM: uniform(0.1, 'float'),
    percReveal: uniform(1.0, 'float'),
    bgLinear: uniform(new THREE.Vector3(bg.r, bg.g, bg.b)),
  };
}

type PerceptionWaveUniforms = ReturnType<typeof createPerceptionWaveUniforms>;

/**
 * Unified TSL material for Steps 01 -> 02 -> 03:
 *  - `toneMapped = false` so Step 01 outputs bit-exact sRGB matching the generated Nano Banana 3 photo.
 *  - Sweeps 3D metric depth wavefronts front-to-back (`progress12` for Depth, `progress23` for Normals).
 */
function createUnifiedPerceptionMaterial(
  photoTex: THREE.Texture,
  heroDepthTex: THREE.DataTexture,
  uProj: HeroProjectionUniforms,
  uWave: PerceptionWaveUniforms,
): THREE.MeshBasicNodeMaterial {
  const mat = new THREE.MeshBasicNodeMaterial({ side: THREE.DoubleSide });
  mat.toneMapped = false;
  mat.polygonOffset = true;
  mat.polygonOffsetFactor = 1.5;
  mat.polygonOffsetUnits = 1.5;

  const unifiedFn = Fn(() => {
    // 1. Step 01: Projective First View + disocclusion silhouette tone when orbiting off-axis
    const rel = positionWorld.sub(uProj.heroPos);
    const xc = dot(rel, uProj.heroRight);
    const yc = dot(rel, uProj.heroUp);
    const zd = max(dot(rel, uProj.heroFwd), float(0.05));

    const pu = float(0.5).add(xc.div(zd.mul(uProj.tanHalfX)).mul(0.5));
    const pv = float(0.5).add(yc.div(zd.mul(uProj.tanHalfY)).mul(0.5));
    const clampedUv = vec2(clamp(pu, 0.001, 0.999), clamp(pv, 0.001, 0.999));

    const projectedRgb = texture(photoTex, clampedUv).rgb;
    const refZ = texture(heroDepthTex, vec2(clampedUv.x, float(1.0).sub(clampedUv.y))).r;

    const inFrustum = pu.greaterThanEqual(0.0)
      .and(pu.lessThanEqual(1.0))
      .and(pv.greaterThanEqual(0.0))
      .and(pv.lessThanEqual(1.0))
      .and(dot(rel, uProj.heroFwd).greaterThan(0.1));

    const notOccluded = zd.lessThanEqual(refZ.mul(1.045).add(0.09));
    const visibleInHero = inFrustum.and(notOccluded);

    const unseenTone = vec3(0.075, 0.082, 0.098).mul(float(0.65).add(normalWorld.y.mul(0.25)));
    const revealMask = smoothstep(float(0.06), float(0.38), uProj.camDisplace);
    const occludedMix = visibleInHero.select(float(0.0), revealMask);
    const firstViewRgb = mix(projectedRgb, unseenTone, occludedMix);

    // 2. Step 02: Hilbert RGB Metric Depth (Barron Power Transform)
    const zMeters = max(positionView.z.negate(), float(0.05));
    const w = clamp(float(1.0).sub(pow(float(1.0).add(zMeters.mul(0.1)), float(-2.0))), 0.0, 1.0);
    const s = w.mul(7.0);

    let depthRgb: any = mix(vec3(0.0, 0.0, 0.0), vec3(1.0, 0.0, 0.0), clamp(s, 0.0, 1.0));
    depthRgb = mix(depthRgb, vec3(1.0, 1.0, 0.0), clamp(s.sub(1.0), 0.0, 1.0));
    depthRgb = mix(depthRgb, vec3(0.0, 1.0, 0.0), clamp(s.sub(2.0), 0.0, 1.0));
    depthRgb = mix(depthRgb, vec3(0.0, 1.0, 1.0), clamp(s.sub(3.0), 0.0, 1.0));
    depthRgb = mix(depthRgb, vec3(0.0, 0.0, 1.0), clamp(s.sub(4.0), 0.0, 1.0));
    depthRgb = mix(depthRgb, vec3(1.0, 0.0, 1.0), clamp(s.sub(5.0), 0.0, 1.0));
    depthRgb = mix(depthRgb, vec3(1.0, 1.0, 1.0), clamp(s.sub(6.0), 0.0, 1.0));

    // 3. Step 03: Ray-oriented 9-Anchor OpenGL Camera-Space Surface Normals + subtle anti-aliased dark wireframe
    const rawN = normalView.normalize();
    const n = dot(rawN, positionView).greaterThan(0.0).select(rawN.negate(), rawN);
    const rawNormalRgb = vec3(
      clamp(float(1.0).sub(n.x).mul(0.5), 0.0, 1.0),
      clamp(float(1.0).add(n.y).mul(0.5), 0.0, 1.0),
      clamp(float(1.0).add(max(n.z, float(0.0))).mul(0.5), 0.0, 1.0),
    );
    const bary = attribute('barycentric', 'vec3');
    const dBary = fwidth(bary);
    const edgeA = smoothstep(vec3(0.0), dBary.mul(1.15), bary);
    const wireMask = float(1.0).sub(min(edgeA.x, min(edgeA.y, edgeA.z)));
    const normalRgb = mix(rawNormalRgb, vec3(0.05, 0.06, 0.09), wireMask.mul(0.24));

    // 4. Front-to-back 3D spatial scan waves (01 -> 02 -> 03)
    const zNorm = clamp(zMeters.sub(uWave.minDepthM).mul(uWave.invSpanDepthM), 0.0, 1.0);
    const f12 = uWave.progress12.mul(1.28).sub(0.14);
    const w12 = float(1.0).sub(smoothstep(f12.sub(0.11), f12.add(0.11), zNorm));
    const crest12 = float(1.0).sub(smoothstep(float(0.0), float(0.045), zNorm.sub(f12).abs()));

    const f23 = uWave.progress23.mul(1.28).sub(0.14);
    const w23 = float(1.0).sub(smoothstep(f23.sub(0.11), f23.add(0.11), zNorm));
    const crest23 = float(1.0).sub(smoothstep(float(0.0), float(0.045), zNorm.sub(f23).abs()));

    let col: any = mix(firstViewRgb, depthRgb, w12);
    col = mix(col, normalRgb, w23);
    const crest = max(crest12, crest23).mul(uWave.scanGlow);
    col = mix(col, vec3(0.92, 0.97, 1.0), clamp(crest.mul(0.65), 0.0, 1.0));

    return mix(uWave.bgLinear, col, uWave.percReveal);
  });

  mat.colorNode = unifiedFn();
  return mat;
}

function classifySurfaceMaterial(label: string): {
  roughness: number;
  metalness: number;
  clearcoat: number;
  clearcoatRoughness: number;
  envMapIntensity: number;
  normalScale: number;
  castShadow: boolean;
  emitterRgb: [number, number, number] | null;
} {
  const s = label.toLowerCase();
  if (s.includes('pendant lamp') || s.includes('globe')) {
    return {
      roughness: 0.18,
      metalness: 0.0,
      clearcoat: 0.65,
      clearcoatRoughness: 0.12,
      envMapIntensity: 1.0,
      normalScale: 0.3,
      castShadow: false,
      emitterRgb: [6.8, 5.8, 4.2],
    };
  }
  if (s.includes('frosted glass window') || s.includes('lantern window')) {
    return {
      roughness: 0.24,
      metalness: 0.0,
      clearcoat: 0.5,
      clearcoatRoughness: 0.18,
      envMapIntensity: 1.1,
      normalScale: 0.3,
      castShadow: false,
      emitterRgb: [3.6, 4.2, 5.0],
    };
  }
  if (s.includes('chrome') || s.includes('tap')) {
    return {
      roughness: 0.08,
      metalness: 0.98,
      clearcoat: 0.5,
      clearcoatRoughness: 0.04,
      envMapIntensity: 1.95,
      normalScale: 0.3,
      castShadow: false,
      emitterRgb: null,
    };
  }
  if (s.includes('mirror')) {
    return {
      roughness: 0.03,
      metalness: 0.92,
      clearcoat: 1.0,
      clearcoatRoughness: 0.02,
      envMapIntensity: 1.85,
      normalScale: 0.06,
      castShadow: false,
      emitterRgb: null,
    };
  }
  if (s.includes('water')) {
    return {
      roughness: 0.04,
      metalness: 0.06,
      clearcoat: 1.0,
      clearcoatRoughness: 0.03,
      envMapIntensity: 1.65,
      normalScale: 0.45,
      castShadow: false,
      emitterRgb: null,
    };
  }
  if (s.includes('tile')) {
    return {
      roughness: 0.17,
      metalness: 0.02,
      clearcoat: 0.62,
      clearcoatRoughness: 0.10,
      envMapIntensity: 1.25,
      normalScale: 0.42,
      castShadow: false,
      emitterRgb: null,
    };
  }
  if (s.includes('ceiling') || s.includes('beam')) {
    return {
      roughness: 0.42,
      metalness: 0.0,
      clearcoat: 0.16,
      clearcoatRoughness: 0.34,
      envMapIntensity: 0.95,
      normalScale: 0.45,
      castShadow: false,
      emitterRgb: null,
    };
  }
  if (s.includes('wood') || s.includes('timber') || s.includes('cypress') || s.includes('bamboo') || s.includes('bench') || s.includes('shelf')) {
    return {
      roughness: 0.46,
      metalness: 0.0,
      clearcoat: 0.18,
      clearcoatRoughness: 0.32,
      envMapIntensity: 0.85,
      normalScale: 0.40,
      castShadow: false,
      emitterRgb: null,
    };
  }
  if (s.includes('mural')) {
    return {
      roughness: 0.34,
      metalness: 0.0,
      clearcoat: 0.24,
      clearcoatRoughness: 0.26,
      envMapIntensity: 0.85,
      normalScale: 0.18,
      castShadow: false,
      emitterRgb: null,
    };
  }
  if (s.includes('bowl') || s.includes('stool') || s.includes('plastic')) {
    return {
      roughness: 0.20,
      metalness: 0.0,
      clearcoat: 0.42,
      clearcoatRoughness: 0.14,
      envMapIntensity: 1.05,
      normalScale: 0.08,
      castShadow: true,
      emitterRgb: null,
    };
  }
  return {
    roughness: 0.70,
    metalness: 0.0,
    clearcoat: 0.0,
    clearcoatRoughness: 0.5,
    envMapIntensity: 0.72,
    normalScale: 0.22,
    castShadow: false,
    emitterRgb: null,
  };
}

function makeSolidDataTex(r: number, g: number, b: number, a = 255): THREE.DataTexture {
  const tex = new THREE.DataTexture(new Uint8Array([r, g, b, a]), 1, 1, THREE.RGBAFormat);
  tex.colorSpace = THREE.NoColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

/** Update Emil Kowalski duplicated clip-path tab overlay (`clip-path: inset(0 Rpx 0 Lpx round 999px)`). */
function syncClipTabOverlay(containerEl: HTMLElement | null, overlayEl: HTMLElement | null, activeBtn: HTMLElement | null): void {
  if (!containerEl || !overlayEl || !activeBtn) return;
  const cRect = containerEl.getBoundingClientRect();
  const bRect = activeBtn.getBoundingClientRect();
  if (cRect.width <= 0) return;
  const leftPx = Math.max(0, bRect.left - cRect.left);
  const rightPx = Math.max(0, cRect.right - bRect.right);
  overlayEl.style.clipPath = `inset(0px ${rightPx.toFixed(1)}px 0px ${leftPx.toFixed(1)}px round 999px)`;
}

class PotemkinSeeingSpace {
  private canvas: HTMLCanvasElement;
  private stageWrapEl: HTMLElement;
  private renderer!: THREE.WebGPURenderer;
  private scene!: THREE.Scene;
  private camera!: THREE.PerspectiveCamera;
  private orbit!: OrbitControls;
  private raycaster = new THREE.Raycaster();
  private gltfLoader = new GLTFLoader();

  private radiantEngine!: RadiantComputeEngine;
  private giUniforms = createRadiantGIUniforms();
  private aoUniforms = createFastSdfAOUniforms();
  private heroProjUniforms = createHeroProjectionUniforms();
  private percWaveUniforms = createPerceptionWaveUniforms();
  private pointCloudOpacity = uniform(1.0, 'float');

  // Cinematic camera-tracked Depth of Field (fast 2-pass early-out Vogel optical bokeh)
  private renderPipeline!: THREE.RenderPipeline;
  private dofNearEdge = uniform(3.15, 'float');
  private dofFarEdge = uniform(11.5, 'float');
  private dofFocalLength = uniform(1.95, 'float');
  private dofBokehScale = uniform(0.0, 'float');
  private activeReflectors: Array<{ dispose?: () => void }> = [];

  private hemiLight!: THREE.HemisphereLight;
  private sunLight!: THREE.DirectionalLight;
  private orbLight!: THREE.PointLight;
  private orbMesh!: THREE.Mesh;
  private skyDome!: THREE.Mesh;
  private skyUniforms = createSkyUniforms();
  private pmremGenerator: THREE.PMREMGenerator | null = null;
  private envRenderTarget: THREE.RenderTarget | null = null;
  private envPresetBuilt: string | null = null;
  private flatNormalPlaceholder = makeSolidDataTex(128, 128, 255, 255);
  private emitterIndices = new Set<number>();

  private stageGroups = {
    pointCloud: new THREE.Group(),
    potemkinFull: new THREE.Group(),
    mirrors: new THREE.Group(),
    perception3d: new THREE.Group(),
  };

  private unifiedPerceptionMat: THREE.MeshBasicNodeMaterial | null = null;
  private heroDepthDataTex: THREE.DataTexture | null = null;

  private activeSceneId = 'sento_bathhouse';
  private activeManifest: BakedShowcaseManifest | null = null;
  private activePhotoCanvas: HTMLCanvasElement | null = null;
  private activeSdf: BakedSdf3DField | null = null;
  private raycastTargets: THREE.Mesh[] = [];
  private activePartNames: string[] = [];
  private genIntro!: NanoBananaGenerationIntro;
  private hudReadyTimer = 0;

  // Lazy scene assembly: critical (photo) first, heavy 3D build in the background during the intro
  private loadToken = 0;
  private sceneBuiltFor: string | null = null;
  private heavyReady: Promise<void> = Promise.resolve();
  private radiantReady: Promise<void> = Promise.resolve();
  private maxAnisotropy = 8;
  // Decoded hi-res texture swaps, applied one texture per calm frame (never during active intro motion)
  private hiResQueue: (() => void)[] = [];
  private hiResToken = 0;
  private staticWindowResolvers: (() => void)[] = [];

  private localTokens: LocalObjectTokens[] = [];
  private worldTokens = new Float32Array(0);
  private giDirty = false;
  private giInFlight = false;
  private bounceCount: 1 | 2 | 3 = 3;
  private sunAzDeg = 34;
  private sunElDeg = 46;

  private activeStage: StageIndex = 5;
  private stageBeforeSpaceHold: StageIndex | null = null;
  private activeCamPreset: CamPresetId = 'hero';

  // Interruptible velocity-preserving 3D camera spring (critically damped, omega = 7.4)
  private camSpringActive = false;
  private camTargetPos = new THREE.Vector3();
  private camTargetLook = new THREE.Vector3();
  private camPosVel = new THREE.Vector3();
  private camLookVel = new THREE.Vector3();
  private userOrbiting = false;

  private tourActive = false;
  private tourStartTs = 0;
  private tourCameraOverridden = false;
  private tourPosCurve: THREE.CatmullRomCurve3 | null = null;
  private tourTgtCurve: THREE.CatmullRomCurve3 | null = null;
  private tourCurveScene = '';
  private tourMorphCard: GenCardImageRect | null = null;
  private tourHudRevealed = false;
  private storyHideTimer = 0;
  private lastStoryKey = '';
  private crossblurTimer = 0;

  // rAF-throttled pointer hover probe (zero raycast cost during orbit!)
  private pendingProbeX = -1;
  private pendingProbeY = -1;
  private probeScheduled = false;

  private keys = new Set<string>();
  private lastFrameTs = performance.now();
  private lastGiMs = 0;
  private activeTasks = 0;

  public ready: Promise<void>;
  private resolveReady!: () => void;

  constructor() {
    this.canvas = document.getElementById('viewport') as HTMLCanvasElement;
    this.stageWrapEl = document.getElementById('stage-wrap') as HTMLElement;
    this.ready = new Promise((res) => {
      this.resolveReady = res;
    });
    this.init().catch((err) => {
      console.error('[Potemkin Seeing Space] Init failed:', err);
    });
  }

  private setBusy(delta: number): void {
    this.activeTasks = Math.max(0, this.activeTasks + delta);
    const fil = document.getElementById('progress-filament');
    fil?.classList.toggle('active', this.activeTasks > 0);
  }

  private async init(): Promise<void> {
    this.genIntro = new NanoBananaGenerationIntro();
    this.genIntro.enterBlackScreen();
    this.setBusy(1);
    const isFirefox = typeof navigator !== 'undefined' && /Firefox\//i.test(navigator.userAgent);
    this.renderer = new THREE.WebGPURenderer({
      canvas: this.canvas,
      antialias: true,
      powerPreference: 'high-performance',
      forceWebGL: isFirefox,
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(
      this.canvas.clientWidth || window.innerWidth,
      this.canvas.clientHeight || window.innerHeight,
      false,
    );
    this.renderer.shadowMap.enabled = true;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.06;
    await this.renderer.init();

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0c0e13);

    this.camera = new THREE.PerspectiveCamera(
      54,
      (this.canvas.clientWidth || window.innerWidth) / Math.max(1, this.canvas.clientHeight || window.innerHeight),
      0.06,
      140,
    );

    this.orbit = new OrbitControls(this.camera, this.canvas);
    this.orbit.enableDamping = true;
    this.orbit.dampingFactor = 0.075;
    this.orbit.rotateSpeed = 0.78;
    this.orbit.addEventListener('start', () => {
      this.userOrbiting = true;
      this.camSpringActive = false;
      this.camPosVel.set(0, 0, 0);
      this.camLookVel.set(0, 0, 0);
      if (this.tourActive) this.tourCameraOverridden = true;
    });
    this.orbit.addEventListener('end', () => {
      this.userOrbiting = false;
    });

    this.hemiLight = new THREE.HemisphereLight(0xe8effc, 0x706353, BASE_HEMI_INTENSITY);
    this.scene.add(this.hemiLight);

    this.sunLight = new THREE.DirectionalLight(0xfff6e8, BASE_SUN_INTENSITY);
    this.sunLight.castShadow = true;
    this.sunLight.shadow.autoUpdate = false;
    this.sunLight.shadow.needsUpdate = true;
    this.sunLight.shadow.mapSize.set(2048, 2048);
    this.sunLight.shadow.camera.near = 0.2;
    this.sunLight.shadow.camera.far = 55;
    this.sunLight.shadow.camera.left = -14;
    this.sunLight.shadow.camera.right = 14;
    this.sunLight.shadow.camera.top = 14;
    this.sunLight.shadow.camera.bottom = -14;
    this.sunLight.shadow.bias = -0.0006;
    this.scene.add(this.sunLight);
    this.scene.add(this.sunLight.target);

    this.orbLight = new THREE.PointLight(0xffc37d, BASE_ORB_INTENSITY, 15, 1.7);
    this.orbLight.position.set(0.35, 1.55, -1.25);
    this.scene.add(this.orbLight);

    const orbGeo = new THREE.SphereGeometry(0.13, 24, 16);
    const orbMat = new THREE.MeshStandardNodeMaterial({
      color: 0xffd49a,
      emissive: 0xffb35c,
      emissiveIntensity: 3.0,
      roughness: 0.2,
    });
    this.orbMesh = new THREE.Mesh(orbGeo, orbMat);
    this.orbMesh.name = 'bounce_orb_emitter';
    this.orbMesh.position.copy(this.orbLight.position);
    this.orbMesh.visible = false;
    this.scene.add(this.orbMesh);

    this.skyDome = createSkyDome(this.skyUniforms);
    this.scene.add(this.skyDome);
    this.pmremGenerator = new THREE.PMREMGenerator(this.renderer);

    this.stageGroups.pointCloud.renderOrder = 10;
    this.scene.add(this.stageGroups.pointCloud);
    this.scene.add(this.stageGroups.potemkinFull);
    this.scene.add(this.stageGroups.mirrors);
    this.scene.add(this.stageGroups.perception3d);

    // Cinematic Depth of Field pipeline: 2-pass early-out Vogel optical bokeh (~12x faster than 160-tap DoF)
    // Keeps midground, real mirrors, and Mount Fuji mural razor-sharp (0 taps!) while blurring near foreground columns.
    this.renderPipeline = new THREE.RenderPipeline(this.renderer);
    const scenePass = pass(this.scene, this.camera);
    const scenePassColor = scenePass.getTextureNode('output');
    const scenePassDepth = scenePass.getTextureNode('depth');
    this.renderPipeline.outputNode = fastBokehDof(
      scenePassColor,
      scenePassDepth,
      this.camera.near,
      this.camera.far,
      this.dofNearEdge,
      this.dofFarEdge,
      this.dofFocalLength,
      this.dofBokehScale,
    );

    this.giUniforms.giIntensity.value = 1.15;
    this.giUniforms.giSaturation.value = 1.20;
    this.aoUniforms.aoRadius.value = 1.10;
    this.aoUniforms.aoIntensity.value = 0.95;

    this.radiantEngine = await RadiantComputeEngine.createUnloadedFromRenderer(this.renderer);
    // Stream RADIANT Q8 weights off-thread immediately, but defer GPU buffer/pipeline upload to a static intro window
    // so cold-boot prompt typing never drops a single frame.
    const radiantBufP = fetch(RADIANT_WEIGHTS_URL).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.arrayBuffer();
    });
    this.radiantReady = radiantBufP
      .then(async (buf) => {
        await this.waitForStaticIntroWindow();
        this.radiantEngine.loadWeightsFromBuffer(buf);
        await this.radiantEngine.setBounceCount(this.bounceCount);
      })
      .catch((err) => {
        console.warn('[RADIANT] Weight load warning:', err);
      });
    this.maxAnisotropy = Math.max(1, Math.min(16, (this.renderer as unknown as { getMaxAnisotropy?: () => number }).getMaxAnisotropy?.() ?? 8));

    this.wireUI();
    await this.populateBakedScenes();

    window.addEventListener('resize', () => this.onResize());
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => this.syncAllClipTabs());
      const sr = document.getElementById('stage-rail');
      const cb = document.getElementById('cam-clip-tabs');
      if (sr) ro.observe(sr);
      if (cb) ro.observe(cb);
    }

    this.renderer.setAnimationLoop(() => this.onFrame());
    this.setBusy(-1);
    this.exposeTestApi();

    // Launch the black-screen Nano Banana 3 generation immediately: only the manifest + photo are needed to
    // start. The full Potemkin 3D scene is assembled lazily in the background while the prompt is typed.
    await this.playNanoBananaGenerationFlow(this.activeSceneId, true);
    this.resolveReady();
  }

  private syncAllClipTabs(): void {
    const stageRail = document.getElementById('stage-rail');
    const stageOverlay = document.getElementById('stage-tabs-overlay');
    const activeStageBtn = document.querySelector<HTMLElement>(`#stage-rail .stage-step[data-stage="${this.activeStage}"]`);
    syncClipTabOverlay(stageRail, stageOverlay, activeStageBtn);

    const camTabs = document.getElementById('cam-clip-tabs');
    const camOverlay = document.getElementById('cam-tabs-overlay');
    const activeCamBtn = document.querySelector<HTMLElement>(`#camera-bar .cam-chip[data-cam="${this.activeCamPreset}"]`);
    syncClipTabOverlay(camTabs, camOverlay, activeCamBtn);
  }

  private runInstantDomAction(fn: () => void): void {
    document.body.classList.add('instant-action');
    fn();
    // Flush layout so transition-duration: 0ms applies only to this keyboard tick
    void document.body.offsetHeight;
    document.body.classList.remove('instant-action');
  }

  private pulseViewportBlur(): void {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    this.canvas.classList.add('stage-crossblur');
    window.clearTimeout(this.crossblurTimer);
    this.crossblurTimer = window.setTimeout(() => {
      this.canvas.classList.remove('stage-crossblur');
    }, 135);
  }

  private updateSunDirection(): void {
    const az = (this.sunAzDeg * Math.PI) / 180;
    const el = (this.sunElDeg * Math.PI) / 180;
    const dist = 18;
    const center = this.activeManifest
      ? new THREE.Vector3(...this.activeManifest.orbPos)
      : new THREE.Vector3(0, 1.2, -1.5);
    this.sunLight.target.position.copy(center);
    this.sunLight.position.set(
      center.x + Math.sin(az) * Math.cos(el) * dist,
      center.y + Math.sin(el) * dist,
      center.z + Math.cos(az) * Math.cos(el) * dist,
    );
    this.sunLight.target.updateMatrixWorld();
    this.sunLight.shadow.needsUpdate = true;
    (this.skyUniforms.sunDir.value as THREE.Vector3)
      .set(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el))
      .normalize();
  }

  private applySkyPreset(preset: BakedShowcaseManifest['envPreset']): void {
    const z = this.skyUniforms.zenith.value as THREE.Vector3;
    const h = this.skyUniforms.horizon.value as THREE.Vector3;
    const g = this.skyUniforms.ground.value as THREE.Vector3;
    if (preset === 'golden_hour_sky') {
      // Rich Egyptian desert sky matching Luxor Hypostyle Hall & Jolteon golden_hour_sky
      z.set(0.22, 0.45, 0.84);
      h.set(0.92, 0.82, 0.68);
      g.set(0.56, 0.45, 0.32);
      this.skyUniforms.sunGlow.value = 0.85;
      this.hemiLight.color.setHex(0xdce8fa);
      this.hemiLight.groundColor.setHex(0xb8966e);
      this.hemiLight.intensity = 0.96;
    } else if (preset === 'clear_day_sky') {
      z.set(0.26, 0.54, 0.90);
      h.set(0.84, 0.90, 0.96);
      g.set(0.32, 0.34, 0.36);
      this.skyUniforms.sunGlow.value = 0.55;
      this.hemiLight.color.setHex(0xe4efff);
      this.hemiLight.groundColor.setHex(0x88847c);
      this.hemiLight.intensity = 0.92;
    } else {
      // Soft overcast frosted daylight for Kyoto Sento Bathhouse skylight lantern + bright wet-tile bounce
      z.set(0.80, 0.85, 0.91);
      h.set(0.93, 0.92, 0.89);
      g.set(0.18, 0.20, 0.22);
      this.skyUniforms.sunGlow.value = 0.12;
      this.hemiLight.color.setHex(0xf0f5fc);
      this.hemiLight.groundColor.setHex(0xc8c2b8);
      this.hemiLight.intensity = 1.12;
    }
    this.buildProceduralEnvironment(preset);
  }

  /**
   * Builds a physically lit PMREM studio/room IBL environment map so chrome taps, bathhouse mirrors,
   * glazed ceramic tiles, bath water, and carved sandstone catch crisp specular reflections instead of black.
   */
  private buildProceduralEnvironment(preset: BakedShowcaseManifest['envPreset']): void {
    if (!this.pmremGenerator || this.envPresetBuilt === preset) return;
    this.envPresetBuilt = preset;

    const envScene = new THREE.Scene();
    const isDesert = preset === 'golden_hour_sky';

    // Ambient room/sky shell (rich contrast so mirrors, chrome taps, and glossy tiles read crisply!)
    const shellGeo = new THREE.SphereGeometry(24, 24, 16);
    const shellMat = new THREE.MeshBasicMaterial({
      color: isDesert ? 0x6f94c8 : 0x5d6974,
      side: THREE.BackSide,
    });
    envScene.add(new THREE.Mesh(shellGeo, shellMat));

    const addPanel = (
      pos: [number, number, number],
      size: [number, number],
      rot: [number, number, number],
      colorHex: number,
      mult: number,
    ) => {
      const m = new THREE.MeshBasicMaterial({ color: new THREE.Color(colorHex).multiplyScalar(mult) });
      const p = new THREE.Mesh(new THREE.PlaneGeometry(size[0], size[1]), m);
      p.position.set(...pos);
      p.rotation.set(...rot);
      envScene.add(p);
    };

    if (isDesert) {
      // Bright sun disc + warm golden horizon band + sandy ground bounce
      addPanel([8, 12, 8], [7, 7], [Math.PI * 0.35, -Math.PI * 0.25, 0], 0xfff0d4, 5.8);
      addPanel([0, -10, 0], [34, 34], [-Math.PI / 2, 0, 0], 0xc9a374, 1.45);
      addPanel([0, 3, -15], [32, 9], [0, 0, 0], 0xf0d5ae, 1.35);
      addPanel([0, 3, 15], [32, 9], [0, Math.PI, 0], 0xd9c2a0, 1.15);
    } else {
      // Sento high-contrast architectural reflection studio: bright frosted skylight bays separated by dark
      // cedar beams + warm glowing globe lamps + luminous ceramic wall bands so mirrors & chrome look unmistakably real!
      addPanel([0, 11, -3], [14, 4.2], [Math.PI / 2, 0, 0], 0xf6faff, 4.6);
      addPanel([0, 11, 3.5], [14, 4.2], [Math.PI / 2, 0, 0], 0xf2f7ff, 4.2);
      addPanel([0, 10.6, 0.2], [16, 1.2], [Math.PI / 2, 0, 0], 0x2c2018, 0.7);
      // Warm glowing glass globe lamps reflecting in the wall mirrors and wet tiles
      addPanel([-11, 5.2, -4.5], [3.6, 3.6], [0, Math.PI / 2, 0], 0xffe4b2, 4.2);
      addPanel([11, 5.2, -4.5], [3.6, 3.6], [0, -Math.PI / 2, 0], 0xffe4b2, 4.2);
      addPanel([-11, 5.2, 5.5], [3.8, 3.8], [0, Math.PI / 2, 0], 0xfff0d0, 3.6);
      addPanel([11, 5.2, 5.5], [3.8, 3.8], [0, -Math.PI / 2, 0], 0xfff0d0, 3.6);
      // Crisp bright ceramic wall strip on south/east/west & Mount Fuji blue-white reflection on north
      addPanel([0, 2.2, 13], [22, 4.5], [0, Math.PI, 0], 0xe6eeea, 1.65);
      addPanel([0, -2.5, 13], [22, 4.0], [0, Math.PI, 0], 0x8ea0a6, 0.9);
      addPanel([0, 1.5, -13], [22, 6.5], [0, 0, 0], 0x6ea8cc, 1.55);
      // Bright wet-tile floor bounce (illuminates the cedar timber ceiling planks cleanly!)
      addPanel([0, -9, 0], [28, 28], [-Math.PI / 2, 0, 0], 0xcfd6dc, 1.5);
    }

    try {
      const nextRT = this.pmremGenerator.fromScene(envScene, 0.035);
      this.envRenderTarget?.dispose();
      this.envRenderTarget = nextRT;
      this.scene.environment = nextRT.texture;
    } catch (err) {
      console.warn('[Potemkin PMREM] fallback skipped:', err);
    } finally {
      envScene.traverse((obj) => {
        const m = obj as THREE.Mesh;
        m.geometry?.dispose();
        if (Array.isArray(m.material)) m.material.forEach((mm) => mm.dispose());
        else m.material?.dispose();
      });
    }
  }

  private async populateBakedScenes(): Promise<void> {
    const sel = document.getElementById('scene-select') as HTMLSelectElement;
    const requestedScene = new URLSearchParams(window.location.search).get('scene')?.trim();
    if (requestedScene) this.activeSceneId = requestedScene;
    try {
      const res = await fetch(`${BASE_URL}nanobanana3/scenes.json`);
      if (res.ok) {
        const data = (await res.json()) as { scenes?: { id: string; title: string }[] };
        if (data.scenes && data.scenes.length > 0) {
          sel.innerHTML = '';
          for (const s of data.scenes) {
            const opt = document.createElement('option');
            opt.value = s.id;
            opt.textContent = s.title;
            sel.appendChild(opt);
          }
          if (requestedScene && !data.scenes.some((s) => s.id === requestedScene)) {
            const opt = document.createElement('option');
            opt.value = requestedScene;
            opt.textContent = requestedScene;
            sel.appendChild(opt);
          } else if (!data.scenes.some((s) => s.id === this.activeSceneId)) {
            this.activeSceneId = data.scenes[0].id;
          }
          sel.value = this.activeSceneId;
        }
      }
    } catch {
      // Static HTML options fallback
    }
  }

  private parseGltfBuffer(
    glbBuffer: ArrayBuffer,
  ): Promise<{ scene: THREE.Group; parser?: { associations?: Map<unknown, { materials?: number }> } }> {
    return new Promise((resolve, reject) => {
      this.gltfLoader.parse(
        glbBuffer,
        '',
        (gltf) => resolve(gltf as { scene: THREE.Group; parser?: { associations?: Map<unknown, { materials?: number }> } }),
        reject,
      );
    });
  }

  public async loadSceneBundle(sceneId: string): Promise<void> {
    const crit = await this.loadSceneCritical(sceneId);
    this.heavyReady = this.buildSceneHeavy(crit);
    await this.heavyReady;
    if (!this.genIntro?.isOpaqueCover) this.pulseViewportBlur();
  }

  private normalizeManifest(sceneId: string, raw: Record<string, unknown>): BakedShowcaseManifest {
    const fov = typeof raw.fovYDeg === 'number' ? raw.fovYDeg : 52;
    const rawMetrics = (raw.metrics ?? {}) as Record<string, unknown>;
    const rawFiles = (raw.files ?? {}) as Record<string, unknown>;
    const rawCams = (raw.cameras ?? {}) as Partial<Record<CamPresetId, CameraViewPreset>>;
    const p95 = typeof rawMetrics.p95DepthMeters === 'number' ? rawMetrics.p95DepthMeters : 8.0;
    const lookDist = Math.max(2.6, Math.min(8.0, p95 * 0.55));
    const bx = Math.max(0.32, Math.min(0.85, lookDist * 0.14));
    const hero: CameraViewPreset = rawCams.hero ?? { pos: [0, 0, 0], target: [0, 0, -lookDist], fovYDeg: fov };
    const cameras: Record<CamPresetId, CameraViewPreset> = {
      hero,
      left: rawCams.left ?? { pos: [-bx, 0.04, -bx * 0.35], target: [0.05, -0.02, -lookDist], fovYDeg: fov + 4 },
      right: rawCams.right ?? { pos: [bx, 0.04, -bx * 0.35], target: [-0.05, -0.02, -lookDist], fovYDeg: fov + 4 },
      walk: rawCams.walk ?? { pos: [0, 0.05, -Math.max(0.45, lookDist * 0.22)], target: [0, -0.02, -lookDist], fovYDeg: fov },
    };
    const partsRaw = rawMetrics.potemkinParts;
    const potemkinParts = Array.isArray(partsRaw)
      ? partsRaw.length
      : typeof rawMetrics.potemkinPartCount === 'number'
        ? rawMetrics.potemkinPartCount
        : typeof partsRaw === 'number'
          ? partsRaw
          : 1;
    const title = typeof raw.title === 'string' && raw.title ? raw.title : sceneId;
    return {
      id: typeof raw.id === 'string' && raw.id ? raw.id : sceneId,
      title,
      subtitle: typeof raw.subtitle === 'string' ? raw.subtitle : 'Nano Banana 3 · Potemkin 3D',
      sceneBrief: typeof raw.sceneBrief === 'string' && raw.sceneBrief ? raw.sceneBrief : title,
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
      fovYDeg: fov,
      pointCloudGridW: Number(raw.pointCloudGridW ?? raw.gridW ?? 288),
      pointCloudGridH: Number(raw.pointCloudGridH ?? raw.gridH ?? 216),
      photoWidth: Number(raw.photoWidth ?? 1024),
      photoHeight: Number(raw.photoHeight ?? 768),
      envPreset: (raw.envPreset as BakedShowcaseManifest['envPreset']) ?? 'arch_overcast',
      sunAzDeg: typeof raw.sunAzDeg === 'number' ? raw.sunAzDeg : 34,
      sunElDeg: typeof raw.sunElDeg === 'number' ? raw.sunElDeg : 46,
      orbPos: Array.isArray(raw.orbPos) && raw.orbPos.length === 3
        ? (raw.orbPos as [number, number, number])
        : [0, 0.35, -Math.max(1.8, Math.min(4.5, lookDist * 0.65))],
      cameras,
      metrics: {
        minDepthMeters: Number(rawMetrics.minDepthMeters ?? 0.5),
        p95DepthMeters: p95,
        maxDepthMeters: Number(rawMetrics.maxDepthMeters ?? p95 * 1.4),
        normalUnitFrac: Number(rawMetrics.normalUnitFrac ?? 1),
        potemkinTriangles: Number(rawMetrics.potemkinTriangles ?? rawMetrics.potemkinFullTriangles ?? 0),
        potemkinParts,
        jolteonStrictPass: Boolean(rawMetrics.jolteonStrictPass ?? true),
        totalElapsedMs: Number(rawMetrics.totalElapsedMs ?? 0),
      },
      files: {
        photo: String(rawFiles.photo ?? 'photo.png'),
        depthHilbert: String(rawFiles.depthHilbert ?? 'depth_hilbert.png'),
        normalsRgb: String(rawFiles.normalsRgb ?? 'normals_rgb.png'),
        viewLeft: String(rawFiles.viewLeft ?? rawFiles.novelLeftPainted ?? 'novel_left_painted.png'),
        viewRight: String(rawFiles.viewRight ?? rawFiles.novelRightPainted ?? 'novel_right_painted.png'),
        atlasPreview: String(rawFiles.atlasPreview ?? rawFiles.bakedAtlas ?? 'potemkin_baked_atlas.png'),
        potemkinGlb: String(rawFiles.potemkinGlb ?? 'potemkin.glb'),
      },
    };
  }

  /** Critical path: only the manifest + generated first-view photo are needed to start the intro. */
  private async loadSceneCritical(sceneId: string): Promise<SceneCriticalAssets> {
    const token = ++this.loadToken;
    this.sceneBuiltFor = null;
    this.hiResQueue = [];
    this.hiResToken++;
    this.activeSceneId = sceneId;
    const base = `${BASE_URL}nanobanana3/${sceneId}`;

    const manifestRes = await fetch(`${base}/manifest.json`);
    if (!manifestRes.ok) throw new Error(`Missing baked manifest for '${sceneId}'`);
    const manifest = this.normalizeManifest(sceneId, (await manifestRes.json()) as Record<string, unknown>);

    // Kick off raw network fetches off-thread now; only decode the photo to start the intro immediately.
    const depthBlobP = fetch(`${base}/${manifest.files.depthHilbert}`).then((r) => r.blob());
    const normBlobP = fetch(`${base}/${manifest.files.normalsRgb}`).then((r) => r.blob());
    const glbP = fetch(`${base}/${manifest.files.potemkinGlb}`).then((r) => r.arrayBuffer());
    depthBlobP.catch(() => {});
    normBlobP.catch(() => {});
    glbP.catch(() => {});
    const photo = await loadImagePixelsAndTexture(`${base}/${manifest.files.photo}`, true);

    this.activeManifest = manifest;
    this.activePhotoCanvas = photo.canvas;
    const titleEl = document.getElementById('scene-card-title');
    if (titleEl) titleEl.textContent = manifest.title;
    return { token, sceneId, base, manifest, photo, depthBlobP, normBlobP, glbP };
  }

  /** Resolves immediately when the intro isn't actively animating typing or WebGL2 dot-matrix frames. */
  private waitForStaticIntroWindow(): Promise<void> {
    if (!this.genIntro?.isAnimatingMotion) return Promise.resolve();
    return new Promise((resolve) => {
      this.staticWindowResolvers.push(resolve);
    });
  }

  private notifyIntroPhase(phase: GenIntroPhase): void {
    if (phase === 'submitting' || phase === 'resolved' || phase === 'exiting' || phase === 'hidden' || phase === 'black') {
      const list = this.staticWindowResolvers.splice(0);
      for (const fn of list) fn();
    }
  }

  /**
   * Heavy path, run strictly off-thread (Web Worker) and during static intro pauses (`submitting` / `resolved`)
   * so active prompt typing and the WebGL2 dot-matrix animation never drop a single frame!
   */
  private async buildSceneHeavy(c: SceneCriticalAssets): Promise<void> {
    this.setBusy(1);
    try {
      const { manifest, photo, base, sceneId } = c;
      const [depthBlob, normBlob, glbBuf] = await Promise.all([c.depthBlobP, c.normBlobP, c.glbP]);
      if (c.token !== this.loadToken) return;

      // Wait for a static pause (e.g. after typing finishes) before running canvas pixel reads & GLB parse
      await this.waitForStaticIntroWindow();
      if (c.token !== this.loadToken) return;

      const [depthHilb, normRgb] = await Promise.all([
        decodeBlobToPixelsAndTexture(depthBlob, false),
        decodeBlobToPixelsAndTexture(normBlob, false),
      ]);
      if (c.token !== this.loadToken) return;

      // Kick off depth decode + normal decode + Poisson integration + point cloud OFF THE MAIN THREAD!
      const percWorkerP = prepPerceptionOffThread({
        photoRgba: photo.rgba,
        photoW: photo.width,
        photoH: photo.height,
        depthRgba: depthHilb.rgba,
        depthW: depthHilb.width,
        depthH: depthHilb.height,
        normRgba: normRgb.rgba,
        normW: normRgb.width,
        normH: normRgb.height,
        gridW: manifest.pointCloudGridW,
        gridH: manifest.pointCloudGridH,
        fovYDeg: manifest.cameras.hero.fovYDeg,
      });

      this.sunAzDeg = manifest.sunAzDeg;
      this.sunElDeg = manifest.sunElDeg;
      await this.waitForStaticIntroWindow();
      if (c.token !== this.loadToken) return;
      this.applySkyPreset(manifest.envPreset);
      this.updateSunDirection();

      for (const refl of this.activeReflectors) {
        refl.dispose?.();
      }
      this.activeReflectors = [];
      for (const grp of Object.values(this.stageGroups)) {
        while (grp.children.length > 0) {
          const ch = grp.children.pop() as THREE.Mesh | THREE.Points | THREE.Object3D;
          if ('geometry' in ch && ch.geometry) (ch.geometry as THREE.BufferGeometry).dispose();
        }
      }
      this.activeSdf?.texture3d.dispose();
      this.heroDepthDataTex?.dispose();
      this.unifiedPerceptionMat?.dispose();

      const minD = Math.max(0.4, manifest.metrics.minDepthMeters * 0.85);
      const maxD = Math.max(minD + 2.5, manifest.metrics.p95DepthMeters * 1.18);
      this.percWaveUniforms.minDepthM.value = minD;
      this.percWaveUniforms.invSpanDepthM.value = 1 / (maxD - minD);
      (this.aoUniforms.revealOrigin.value as THREE.Vector3).set(...manifest.cameras.hero.pos);
      this.aoUniforms.revealMinD.value = minD;
      this.aoUniforms.revealInvSpan.value = 1 / (maxD - minD);

      // Parse GLB during static pause so it never interrupts typing or WebGL2 dot-matrix animation
      await this.waitForStaticIntroWindow();
      if (c.token !== this.loadToken) return;
      const gltf = await this.parseGltfBuffer(glbBuf.slice(0));
      if (c.token !== this.loadToken) return;
      gltf.scene.updateMatrixWorld(true);

      const rawMeshes: THREE.Mesh[] = [];
      gltf.scene.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          rawMeshes.push(obj as THREE.Mesh);
        }
      });

      const sdfGeos: THREE.BufferGeometry[] = [];
      this.localTokens = [];
      this.raycastTargets = [];
      this.activePartNames = [];
      this.emitterIndices.clear();

      // Finish off-thread perception result (already running in worker during GLB parse!)
      const percOut = await percWorkerP;
      if (c.token !== this.loadToken) return;

      let depthMeters: Float32Array;
      let pcPositionsLocal: Float32Array;
      let pcColors: Float32Array;
      if (percOut) {
        depthMeters = percOut.depthMeters;
        pcPositionsLocal = percOut.pcPositions;
        pcColors = percOut.pcColors;
      } else {
        const decDepth = decodeHilbertDepth(depthHilb.rgba, depthHilb.width, depthHilb.height, { clipMaxM: 45.0 });
        const decNorm = decodeSurfaceNormals(normRgb.rgba, normRgb.width, normRgb.height, 'opengl');
        const grid = integrateNormalDepth(
          photo.rgba, photo.width, photo.height,
          decDepth.depthMeters, depthHilb.width, depthHilb.height,
          decNorm.normals, normRgb.width, normRgb.height,
          {
            gridW: manifest.pointCloudGridW,
            gridH: manifest.pointCloudGridH,
            fovYDeg: manifest.cameras.hero.fovYDeg,
            minDepthM: 0.35,
            maxDepthM: Math.max(12.0, Math.min(42.0, decDepth.p95Meters * 1.6)),
          },
        );
        const pcLocal = buildPointCloudData(grid, true);
        depthMeters = decDepth.depthMeters;
        pcPositionsLocal = pcLocal.positions;
        pcColors = pcLocal.colors;
      }

      const pcWorldPositions = transformPointCloudToWorld(pcPositionsLocal, manifest.cameras.hero);
      const pcGeo = new THREE.BufferGeometry();
      pcGeo.setAttribute('position', new THREE.BufferAttribute(pcWorldPositions, 3));
      pcGeo.setAttribute('color', new THREE.BufferAttribute(pcColors, 3));
      const pcMat = new THREE.PointsNodeMaterial({
        vertexColors: true,
        size: 3.4,
        sizeAttenuation: false,
        transparent: true,
        depthWrite: true,
        depthTest: true,
      });
      const pcFront = revealFrontNodes(this.aoUniforms);
      pcMat.opacityNode = this.pointCloudOpacity.mul(
        smoothstep(pcFront.front.sub(0.025), pcFront.front.add(0.06), pcFront.zNorm),
      );
      const pcPoints = new THREE.Points(pcGeo, pcMat);
      pcPoints.renderOrder = 10;
      this.stageGroups.pointCloud.add(pcPoints);

      const heroBasis = computeCameraBasis(manifest.cameras.hero);
      (this.heroProjUniforms.heroPos.value as THREE.Vector3).copy(heroBasis.pos);
      (this.heroProjUniforms.heroRight.value as THREE.Vector3).copy(heroBasis.right);
      (this.heroProjUniforms.heroUp.value as THREE.Vector3).copy(heroBasis.up);
      (this.heroProjUniforms.heroFwd.value as THREE.Vector3).copy(heroBasis.fwd);
      this.heroProjUniforms.tanHalfX.value = heroBasis.tanHalfX;
      this.heroProjUniforms.tanHalfY.value = heroBasis.tanHalfY;
      this.heroProjUniforms.camDisplace.value = 0.0;

      this.heroDepthDataTex = new THREE.DataTexture(
        depthMeters,
        depthHilb.width,
        depthHilb.height,
        THREE.RedFormat,
        THREE.FloatType,
      );
      this.heroDepthDataTex.minFilter = THREE.NearestFilter;
      this.heroDepthDataTex.magFilter = THREE.NearestFilter;
      this.heroDepthDataTex.wrapS = THREE.ClampToEdgeWrapping;
      this.heroDepthDataTex.wrapT = THREE.ClampToEdgeWrapping;
      this.heroDepthDataTex.generateMipmaps = false;
      this.heroDepthDataTex.needsUpdate = true;

      this.unifiedPerceptionMat = createUnifiedPerceptionMaterial(
        photo.tex,
        this.heroDepthDataTex,
        this.heroProjUniforms,
        this.percWaveUniforms,
      );

      // Build meshes & sample multi-LOD patches strictly inside static windows (never stalling active animation)
      const maxRadiantSceneMeshes = Math.min(rawMeshes.length, 46);
      let sliceStart = performance.now();
      for (let i = 0; i < maxRadiantSceneMeshes; i++) {
        if (this.genIntro?.isAnimatingMotion) {
          await this.waitForStaticIntroWindow();
          if (c.token !== this.loadToken) return;
          sliceStart = performance.now();
        }
        const src = rawMeshes[i];
        const worldGeo = src.geometry.clone();
        worldGeo.applyMatrix4(src.matrixWorld);
        if (!worldGeo.attributes.normal) {
          worldGeo.computeVertexNormals();
        }
        worldGeo.computeBoundingBox();
        worldGeo.computeBoundingSphere();

        const posOnly = new THREE.BufferGeometry();
        posOnly.setAttribute('position', worldGeo.getAttribute('position'));
        if (worldGeo.getIndex()) posOnly.setIndex(worldGeo.getIndex());
        sdfGeos.push(posOnly);

        const srcMat = (Array.isArray(src.material) ? src.material[0] : src.material) as THREE.MeshStandardMaterial;
        const matLabel = srcMat?.name || src.name || `part_${i}`;
        const surfSpec = classifySurfaceMaterial(matLabel);

        // Crisp textures at grazing angles (floors, long walls, column shafts): max anisotropic filtering
        for (const t of [srcMat?.map, srcMat?.normalMap, srcMat?.roughnessMap, srcMat?.metalnessMap, srcMat?.aoMap]) {
          if (t) t.anisotropy = this.maxAnisotropy;
        }

        // Bind neutral 1x1 normal + calibrated ORM placeholders when GLB omits them (e.g. Sento)
        // so the lazy 4K normal & ORM maps swap in with zero shader recompilation.
        const hasOrm = Boolean(srcMat?.roughnessMap || srcMat?.aoMap);
        const ormPlaceholder = hasOrm
          ? null
          : makeSolidDataTex(255, Math.round(surfSpec.roughness * 255), Math.round(surfSpec.metalness * 255), 255);
        const initialNormal = srcMat?.normalMap ?? this.flatNormalPlaceholder;
        const initialOrm = srcMat?.roughnessMap ?? srcMat?.aoMap ?? ormPlaceholder;

        const isMirrorMesh = /\bmirror\b/i.test(matLabel);
        const usePhysical = !isMirrorMesh && surfSpec.clearcoat > 0.01;
        const baseMatParams = {
          color: isMirrorMesh
            ? new THREE.Color(0x525962)
            : srcMat?.color
              ? srcMat.color.clone()
              : new THREE.Color(0xffffff),
          map: isMirrorMesh ? null : srcMat?.map ?? null,
          normalMap: initialNormal,
          normalScale: srcMat?.normalScale
            ? srcMat.normalScale.clone().multiplyScalar(0.95)
            : new THREE.Vector2(surfSpec.normalScale, surfSpec.normalScale),
          roughnessMap: isMirrorMesh ? null : initialOrm,
          metalnessMap: isMirrorMesh ? null : initialOrm,
          aoMap: isMirrorMesh ? null : initialOrm,
          roughness: isMirrorMesh ? 0.24 : 1.0,
          metalness: isMirrorMesh ? 0.88 : 1.0,
          envMapIntensity: surfSpec.envMapIntensity,
          side: THREE.DoubleSide,
          polygonOffset: true,
          polygonOffsetFactor: 2.0,
          polygonOffsetUnits: 2.0,
        };
        const nodeMat = usePhysical
          ? new THREE.MeshPhysicalNodeMaterial({
              ...baseMatParams,
              clearcoat: surfSpec.clearcoat,
              clearcoatRoughness: surfSpec.clearcoatRoughness,
            })
          : new THREE.MeshStandardNodeMaterial(baseMatParams);
        nodeMat.userData.gltfMaterialIndex = isMirrorMesh ? -1 : rawMaterialIndex(gltf, srcMat, i);
        if (isMirrorMesh) {
          this.buildPlanarMirrorsForMesh(worldGeo);
        }
        if (surfSpec.emitterRgb) {
          nodeMat.emissive = new THREE.Color(
            Math.min(1, surfSpec.emitterRgb[0] / 6.5),
            Math.min(1, surfSpec.emitterRgb[1] / 6.5),
            Math.min(1, surfSpec.emitterRgb[2] / 6.5),
          );
          nodeMat.emissiveIntensity = 1.6;
        }

        const mesh = new THREE.Mesh(worldGeo, nodeMat);
        mesh.name = matLabel;
        mesh.castShadow = sceneId === 'sento_bathhouse' ? surfSpec.castShadow : false;
        mesh.receiveShadow = true;
        mesh.updateMatrixWorld(true);
        this.stageGroups.potemkinFull.add(mesh);
        this.raycastTargets.push(mesh);
        this.activePartNames.push(matLabel);

        // Non-indexed copy with per-triangle barycentric coordinates for crisp anti-aliased Step 03 normal wireframe
        const percGeo = worldGeo.index ? worldGeo.toNonIndexed() : worldGeo.clone();
        const percVertCount = percGeo.getAttribute('position').count;
        const baryArr = new Float32Array(percVertCount * 3);
        for (let v = 0; v < percVertCount; v += 3) {
          baryArr[v * 3] = 1;
          baryArr[(v + 1) * 3 + 1] = 1;
          baryArr[(v + 2) * 3 + 2] = 1;
        }
        percGeo.setAttribute('barycentric', new THREE.BufferAttribute(baryArr, 3));
        const percMesh = new THREE.Mesh(percGeo, this.unifiedPerceptionMat);
        percMesh.name = `perc_${matLabel}`;
        this.stageGroups.perception3d.add(percMesh);

        const tok = sampleMeshMultiLOD(mesh, i, 2, 0.35, false);
        if (surfSpec.emitterRgb) {
          tok.emission = surfSpec.emitterRgb;
          this.emitterIndices.add(i);
        }
        this.localTokens.push(tok);
        if (performance.now() - sliceStart > 3.5) {
          await yieldToMain();
          sliceStart = performance.now();
        }
      }
      if (c.token !== this.loadToken) return;

      // 4. Bake 1-Lipschitz FP16 3D SDF via `wrong-nebula/Fast-SDF-AO` (100% off-thread in worker!)
      await this.waitForStaticIntroWindow();
      if (c.token !== this.loadToken) {
        for (const g of sdfGeos) g.dispose();
        return;
      }
      const mergedForSdf = mergeGeometries(sdfGeos, false);
      const sdfPromise = bakeSceneFastSdfTextureAsync(mergedForSdf, { maxRes: 72, reach: 1.35, signed: false });
      mergedForSdf.dispose();
      for (const g of sdfGeos) g.dispose();

      // Start off-thread 4K texture fetch + ImageBitmap decode in parallel while dot-matrix runs!
      const hiResFetchP = this.prefetchHiResTextures(c.token, base);
      void hiResFetchP;

      const bakedSdf = await sdfPromise;
      if (c.token !== this.loadToken) {
        bakedSdf.texture3d.dispose();
        return;
      }
      this.activeSdf = bakedSdf;
      syncFastSdfUniformsFromVolume(this.aoUniforms, this.activeSdf.volume);
      await this.radiantReady;
      // Wait for the static resolved-image hold before touching WebGPU buffers/compute!
      await this.waitForStaticIntroWindow();
      if (c.token !== this.loadToken) return;

      // 5. Interactive RADIANT bounce-light orb emitter
      this.orbLight.position.set(...manifest.orbPos);
      this.orbMesh.position.copy(this.orbLight.position);
      (this.aoUniforms.dynOrbPos.value as THREE.Vector3).copy(this.orbMesh.position);
      this.orbMesh.updateMatrixWorld(true);

      const orbIdx = this.localTokens.length;
      this.emitterIndices.add(orbIdx);
      const orbTok = sampleMeshMultiLOD(this.orbMesh, orbIdx, 2, 0.35, false);
      orbTok.emission = [10.5, 6.8, 3.2];
      orbTok.albedo = [1.0, 0.86, 0.66];
      this.localTokens.push(orbTok);

      // 6. Attach unified RADIANT Order-1 SH GI + Fast-SDF-AO TSL nodes (using 'eco' ~240 patches for locked 60-120fps!)
      this.packTokensForCurrentCamera();
      for (let i = 0; i < this.stageGroups.potemkinFull.children.length; i++) {
        const mesh = this.stageGroups.potemkinFull.children[i] as THREE.Mesh;
        const tok = this.localTokens[i];
        const isTilePart = sceneId === 'sento_bathhouse' && mesh.name.toLowerCase().includes('tile');
        applyRadiantAndFastSdfAO(
          mesh.material as THREE.MeshStandardNodeMaterial,
          this.radiantEngine,
          i,
          this.giUniforms,
          this.activeSdf.texture3d,
          this.aoUniforms,
          {
            isEmitter: this.emitterIndices.has(i),
            patchStart: tok.patchStart,
            patchCount: tok.patches.length,
            tileMicroGlaze: isTilePart,
          },
        );
      }

      this.camera.fov = this.computeEffectiveFovY(manifest.cameras.hero.fovYDeg);
      this.camera.updateProjectionMatrix();
      this.jumpToCameraPreset('hero', false);

      await this.recomputeRadiantGI();
      if (c.token !== this.loadToken) return;

      this.setStage(this.activeStage, { instant: true });
      this.sunLight.shadow.needsUpdate = true;
      this.updateSceneMetricsFooter();
      this.sceneBuiltFor = sceneId;
    } finally {
      this.setBusy(-1);
    }
  }

  /**
   * Turns planar wall-mirror boxes in the GLB into true real-time Three.js WebGPU `reflector()` mirrors,
   * grouping coplanar room-facing mirror panes into shared reflection passes (auto-culled when facing away).
   */
  private buildPlanarMirrorsForMesh(worldGeo: THREE.BufferGeometry): void {
    const pos = worldGeo.getAttribute('position');
    if (!pos || pos.count < 24) return;

    // Extract individual mirror box bounds (24 vertices per rectangular box in GLB)
    interface MirrorPane {
      minX: number;
      maxX: number;
      minY: number;
      maxY: number;
      planeZ: number;
      signZ: 1 | -1;
    }
    const panesByPlane = new Map<string, MirrorPane[]>();
    const stride = 24;
    for (let start = 0; start + stride <= pos.count; start += stride) {
      let minX = Infinity, maxX = -Infinity;
      let minY = Infinity, maxY = -Infinity;
      let minZ = Infinity, maxZ = -Infinity;
      for (let v = start; v < start + stride; v++) {
        const x = pos.getX(v), y = pos.getY(v), z = pos.getZ(v);
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
      }
      if (maxX - minX < 0.1 || maxY - minY < 0.1) continue;
      // Thin Z-aligned wall mirror box: pick the exposed room-facing side (+Z on front partition, -Z on rear/south wall)
      const midZ = (minZ + maxZ) * 0.5;
      const signZ: 1 | -1 = midZ > 0.45 && midZ < 2.2 ? 1 : -1;
      const planeZ = (signZ > 0 ? maxZ : minZ) + signZ * 0.0025;
      const key = `${signZ}_${Math.round(planeZ * 20)}`;
      let list = panesByPlane.get(key);
      if (!list) {
        list = [];
        panesByPlane.set(key, list);
      }
      list.push({ minX, maxX, minY, maxY, planeZ, signZ });
    }

    const resScale = window.innerWidth < 640 ? 0.36 : 0.46;
    const { front: revealFront, zNorm: revealZ } = revealFrontNodes(this.aoUniforms);
    const revealMask = float(1.0).sub(smoothstep(revealFront.sub(0.03), revealFront.add(0.03), revealZ));
    const crestGlow = float(1.0)
      .sub(smoothstep(float(0.0), float(0.05), revealZ.sub(revealFront).abs()))
      .mul(this.aoUniforms.revealGlow);
    const crestRgb = vec3(0.62, 0.78, 1.0).mul(crestGlow.mul(1.6));

    for (const panes of panesByPlane.values()) {
      if (panes.length === 0) continue;
      const signZ = panes[0].signZ;
      const planeZ = panes.reduce((s, p) => s + p.planeZ, 0) / panes.length;
      let cx = 0, cy = 0;
      for (const p of panes) {
        cx += (p.minX + p.maxX) * 0.5;
        cy += (p.minY + p.maxY) * 0.5;
      }
      cx /= panes.length;
      cy /= panes.length;

      // Build one merged plane geometry of inset glass quads with exact [0, 1]^2 UVs per mirror panel
      const verts: number[] = [];
      const norms: number[] = [];
      const uvs: number[] = [];
      const inds: number[] = [];
      const inset = 0.006; // 6mm metallic bezel margin around each glass pane

      for (const p of panes) {
        const x0 = p.minX + inset;
        const x1 = p.maxX - inset;
        const y0 = p.minY + inset;
        const y1 = p.maxY - inset;
        if (x1 <= x0 || y1 <= y0) continue;
        const baseIdx = verts.length / 3;
        if (signZ > 0) {
          verts.push(x0, y0, planeZ, x1, y0, planeZ, x1, y1, planeZ, x0, y1, planeZ);
        } else {
          verts.push(x1, y0, planeZ, x0, y0, planeZ, x0, y1, planeZ, x1, y1, planeZ);
        }
        for (let k = 0; k < 4; k++) norms.push(0, 0, signZ);
        uvs.push(0, 0, 1, 0, 1, 1, 0, 1);
        inds.push(baseIdx, baseIdx + 1, baseIdx + 2, baseIdx, baseIdx + 2, baseIdx + 3);
      }

      if (inds.length === 0) continue;

      const refl = reflector({ resolutionScale: resScale, bounces: false });
      refl.target.position.set(cx, cy, planeZ);
      refl.target.rotation.set(0, signZ > 0 ? 0 : Math.PI, 0);
      refl.target.updateMatrixWorld(true);
      this.stageGroups.mirrors.add(refl.target);
      this.activeReflectors.push(refl);

      const mirrorGeo = new THREE.BufferGeometry();
      mirrorGeo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
      mirrorGeo.setAttribute('normal', new THREE.Float32BufferAttribute(norms, 3));
      mirrorGeo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
      mirrorGeo.setIndex(inds);
      mirrorGeo.computeBoundingBox();
      mirrorGeo.computeBoundingSphere();

      const mirrorMat = new THREE.MeshBasicNodeMaterial({
        side: THREE.FrontSide,
      });
      // Authentic silvered soda-lime mirror glass (zero alphaTest/discard -> preserves hardware Early-Z!)
      mirrorMat.colorNode = Fn(() => {
        const qUv = uv();
        const edgeDist = min(min(qUv.x, float(1.0).sub(qUv.x)), min(qUv.y, float(1.0).sub(qUv.y)));
        const bevel = smoothstep(float(0.0), float(0.022), edgeDist);
        const ndotv = clamp(dot(normalView.normalize(), positionView.negate().normalize()).abs(), 0.0, 1.0);
        const fresnel = pow(float(1.0).sub(ndotv), 4.0);
        const reflRgb = refl.rgb.mul(vec3(0.91, 0.96, 0.95)).mul(mix(float(0.88), float(1.04), fresnel));
        const glassCol = reflRgb.add(vec3(0.012, 0.015, 0.017));
        const bevelFrame = vec3(0.24, 0.27, 0.30);
        return mix(bevelFrame, glassCol, bevel).mul(revealMask).add(crestRgb);
      })();

      const mirrorMesh = new THREE.Mesh(mirrorGeo, mirrorMat);
      mirrorMesh.name = signZ > 0 ? 'wall_mirror_reflector_front' : 'wall_mirror_reflector_rear';
      this.stageGroups.mirrors.add(mirrorMesh);
    }
  }

  /**
   * Compiles every GPU pipeline the 5-step sequence will need (perception waves, point cloud, lit Potemkin 3D,
   * planar mirrors, and DoF post-processing) while the intro overlay is still opaque.
   */
  private async warmUpPipelines(): Promise<void> {
    const g = this.stageGroups;
    const prev = [
      g.perception3d.visible,
      g.pointCloud.visible,
      g.potemkinFull.visible,
      g.mirrors.visible,
      this.skyDome.visible,
      this.orbMesh.visible,
    ];
    const prevBokeh = Number(this.dofBokehScale.value);
    g.perception3d.visible =
      g.pointCloud.visible =
      g.potemkinFull.visible =
      g.mirrors.visible =
      this.skyDome.visible =
      this.orbMesh.visible =
        true;
    try {
      const r = this.renderer as unknown as { compileAsync?: (s: THREE.Object3D, c: THREE.Camera) => Promise<void> };
      if (r.compileAsync) await r.compileAsync(this.scene, this.camera);
      this.sunLight.shadow.needsUpdate = true;
      this.dofBokehScale.value = 3.6;
      this.renderPipeline.render();
    } catch (err) {
      console.warn('[Potemkin warm-up] compileAsync failed:', err);
    } finally {
      this.dofBokehScale.value = prevBokeh;
      [
        g.perception3d.visible,
        g.pointCloud.visible,
        g.potemkinFull.visible,
        g.mirrors.visible,
        this.skyDome.visible,
        this.orbMesh.visible,
      ] = prev;
    }
  }

  /** Fetch + decode (off the main thread) the repaired atlas pages produced by scripts/repair-potemkin-atlas.mjs. */
  private async prefetchHiResTextures(token: number, base: string): Promise<void> {
    const texToken = this.hiResToken;
    try {
      const res = await fetch(`${base}/tex/tex.json`);
      if (!res.ok) return;
      const manifest = (await res.json()) as HiResTexManifest;
      const fetchBlob = async (file: string): Promise<Blob> => {
        const r = await fetch(`${base}/tex/${file}`);
        if (!r.ok) throw new Error(`HTTP ${r.status} for ${file}`);
        return r.blob();
      };
      const decodeBlob = async (blob: Blob, color: boolean): Promise<THREE.Texture> => {
        // Wait for a static pause before GPU-process 4096x4096 JPEG decode so the WebGL2 dot-matrix stays locked at 60fps
        await this.waitForStaticIntroWindow();
        const bmp = await createImageBitmap(blob, {
          imageOrientation: 'none',
          premultiplyAlpha: 'none',
          colorSpaceConversion: 'none',
        });
        const tex = new THREE.Texture(bmp as unknown as HTMLImageElement);
        tex.flipY = false;
        tex.colorSpace = color ? THREE.SRGBColorSpace : THREE.NoColorSpace;
        tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.generateMipmaps = true;
        tex.anisotropy = this.maxAnisotropy;
        tex.needsUpdate = true;
        return tex;
      };
      for (const page of manifest.pages) {
        const [baseBlob, normalBlob, ormBlob] = await Promise.all([
          fetchBlob(page.base),
          page.normal ? fetchBlob(page.normal) : Promise.resolve(null),
          page.orm ? fetchBlob(page.orm) : Promise.resolve(null),
        ]);
        if (token !== this.loadToken || texToken !== this.hiResToken) return;
        const baseTex = await decodeBlob(baseBlob, true);
        const normalTex = normalBlob ? await decodeBlob(normalBlob, false) : null;
        const ormTex = ormBlob ? await decodeBlob(ormBlob, false) : null;
        if (token !== this.loadToken || texToken !== this.hiResToken) {
          baseTex.dispose(); normalTex?.dispose(); ormTex?.dispose();
          return;
        }
        // Queue each 4K texture individually (base, normal, orm) so no single frame uploads 3×64MB at once!
        const enqueueTexSwap = (kind: 'map' | 'normal' | 'orm', tex: THREE.Texture) => {
          this.hiResQueue.push(() => {
            if (token !== this.loadToken) return;
            const r = this.renderer as unknown as { initTexture?: (t: THREE.Texture) => void };
            r.initTexture?.(tex);
            for (const child of this.stageGroups.potemkinFull.children) {
              const mat = (child as THREE.Mesh).material as THREE.MeshStandardNodeMaterial;
              const idx = mat.userData.gltfMaterialIndex as number | undefined;
              if (page.material !== 'all' && idx !== page.material) continue;
              const nodes = mat.userData.texNodes as { map: TexNodeRef; normal: TexNodeRef; orm: TexNodeRef } | undefined;
              const target = nodes?.[kind];
              if (target) {
                tex.wrapS = tex.wrapT = target.value.wrapS;
                target.value = tex;
              }
            }
          });
        };
        enqueueTexSwap('map', baseTex);
        if (normalTex) enqueueTexSwap('normal', normalTex);
        if (ormTex) enqueueTexSwap('orm', ormTex);
      }
    } catch (err) {
      console.warn('[Potemkin hi-res textures] skipped:', err);
    }
  }

  private packTokensForCurrentCamera(): void {
    let cursor = 0;
    for (let i = 0; i < this.localTokens.length; i++) {
      const tok = this.localTokens[i];
      const isEm = this.emitterIndices.has(i);
      const lod = isEm ? 8 : selectObjectLOD(tok, this.camera, 'eco', false);
      tok.activeLod = lod;
      tok.patches = tok.lods?.[lod] ?? tok.patches;
      tok.patchStart = cursor;
      cursor += tok.patches.length;

      const mat = tok.mesh.material as THREE.MeshStandardNodeMaterial;
      const handle = mat.userData?.radiantGI;
      if (handle) {
        handle.patchStart.value = tok.patchStart;
        handle.patchCount.value = tok.patches.length;
      }
    }

    if (this.worldTokens.length !== cursor * TOKEN_STRIDE) {
      this.worldTokens = new Float32Array(cursor * TOKEN_STRIDE);
    }
    for (let i = 0; i < this.localTokens.length; i++) {
      this.localTokens[i].mesh.updateMatrixWorld(true);
      writeWorldTokens(this.localTokens[i], this.worldTokens, this.localTokens[i].patchStart);
    }
  }

  private async recomputeRadiantGI(): Promise<void> {
    if (!this.radiantEngine?.isWeightsLoaded || this.localTokens.length === 0 || this.giInFlight) return;
    this.giInFlight = true;
    this.giDirty = false;
    try {
      this.packTokensForCurrentCamera();
      const ranges = this.localTokens.map((t, idx) => ({
        objectId: idx,
        patchStart: t.patchStart,
        patchCount: t.patches.length,
      }));
      const t0 = performance.now();
      await this.radiantEngine.inferTokens(this.worldTokens, true, false, ranges, this.bounceCount);
      this.lastGiMs = performance.now() - t0;
    } finally {
      this.giInFlight = false;
    }
  }

  /** Fusion front (0 = Potemkin fully dissolved into points, 1 = solid) + crest glow. Lighting stays constant. */
  private setMeshRevealFactor(reveal01: number, glow = 0): void {
    this.aoUniforms.meshReveal.value = Math.max(0, Math.min(1, reveal01));
    this.aoUniforms.revealGlow.value = glow;
  }

  private clearViewportCardMorph(): void {
    this.stageWrapEl.style.transform = '';
    this.stageWrapEl.style.clipPath = '';
    document.body.classList.remove('card-morphing');
  }

  /** Widens vertical FOV gracefully on portrait mobile viewports so rooms frame cleanly without tunnel cropping. */
  private computeEffectiveFovY(baseFovYDeg: number): number {
    const w = this.canvas?.clientWidth || window.innerWidth || 1280;
    const h = this.canvas?.clientHeight || window.innerHeight || 800;
    const aspect = w / Math.max(1, h);
    if (aspect >= 1.15) return baseFovYDeg;
    return Math.min(76, baseFovYDeg + (1.15 - aspect) * 32);
  }

  private applyViewportCardMorph(card: GenCardImageRect, progress01: number): void {
    const vpW = window.innerWidth || 1280;
    const vpH = window.innerHeight || 800;
    if (progress01 >= 0.999) {
      this.clearViewportCardMorph();
      return;
    }

    const isPortrait = vpW < (4 / 3) * vpH;
    const s0 = isPortrait ? Math.min(1, card.width / Math.max(1, vpW)) : Math.min(1, card.height / Math.max(1, vpH));
    const tx0 = card.cx - vpW * 0.5;
    const ty0 = card.cy - vpH * 0.5;
    const cropX0 = isPortrait ? 0 : Math.max(0, (vpW - (4 / 3) * vpH) * 0.5);
    const cropY0 = isPortrait ? Math.max(0, (vpH - vpW * 0.75) * 0.5) : 0;

    const inv = 1 - progress01;
    const s = s0 + (1 - s0) * progress01;
    const tx = tx0 * inv;
    const ty = ty0 * inv;
    const cropX = cropX0 * inv;
    const cropY = cropY0 * inv;
    const rad = (card.radius * inv) / Math.max(0.15, s);

    this.stageWrapEl.style.transform = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${s.toFixed(4)})`;
    this.stageWrapEl.style.clipPath = `inset(${cropY.toFixed(2)}px ${cropX.toFixed(2)}px ${cropY.toFixed(2)}px ${cropX.toFixed(2)}px round ${rad.toFixed(2)}px)`;
  }

  private showStoryPill(badge: string, text: string, autoHideMs = 0): void {
    const pill = document.getElementById('story-pill');
    const badgeEl = document.getElementById('story-step-badge');
    const textEl = document.getElementById('story-step-text');
    if (!pill || !badgeEl || !textEl) return;

    window.clearTimeout(this.storyHideTimer);
    const key = `${badge}|${text}`;
    const wasVisible = pill.dataset.visible === 'true';
    pill.dataset.visible = 'true';

    if (this.lastStoryKey !== key) {
      this.lastStoryKey = key;
      badgeEl.textContent = badge;
      if (wasVisible) {
        textEl.classList.add('morphing');
        window.setTimeout(() => {
          textEl.textContent = text;
          textEl.classList.remove('morphing');
        }, 70);
      } else {
        textEl.textContent = text;
      }
    }

    if (autoHideMs > 0) {
      this.storyHideTimer = window.setTimeout(() => {
        pill.dataset.visible = 'false';
      }, autoHideMs);
    }
  }

  private hideStoryPill(): void {
    window.clearTimeout(this.storyHideTimer);
    const pill = document.getElementById('story-pill');
    if (pill) pill.dataset.visible = 'false';
  }

  public setStage(
    stage: StageIndex,
    opts: { instant?: boolean; fromTourWave?: boolean; announce?: boolean } = {},
  ): void {
    const prevStage = this.activeStage;
    this.activeStage = stage;

    const applyDom = () => {
      for (const btn of document.querySelectorAll<HTMLButtonElement>('#stage-rail .stage-step')) {
        btn.dataset.active = Number(btn.dataset.stage) === stage ? 'true' : 'false';
      }
      for (const card of document.querySelectorAll<HTMLButtonElement>('#map-thumbs .thumb-card')) {
        card.dataset.active = Number(card.dataset.stage) === stage ? 'true' : 'false';
      }
      this.syncAllClipTabs();
    };

    if (opts.instant) {
      this.runInstantDomAction(applyDom);
    } else {
      applyDom();
      if (prevStage !== stage && !opts.fromTourWave) {
        this.pulseViewportBlur();
      }
    }

    const stepPill = document.getElementById('step-pill');
    if (stepPill) stepPill.textContent = `0${stage} / 05`;

    const explainer = document.getElementById('step-explainer');
    if (explainer) {
      if (!opts.instant && prevStage !== stage) {
        explainer.classList.add('morphing');
        window.setTimeout(() => {
          explainer.textContent = STEP_CAPTIONS[stage];
          explainer.classList.remove('morphing');
        }, 70);
      } else {
        explainer.textContent = STEP_CAPTIONS[stage];
      }
    }

    if (opts.announce) {
      this.showStoryPill(`0${stage} / 05`, STORY_STEP_COPY[stage], 2200);
    }

    if (opts.fromTourWave) return;

    this.setMeshRevealFactor(stage === 4 ? 0.0 : 1.0, 0.0);
    this.pointCloudOpacity.value = 1.0;
    this.percWaveUniforms.percReveal.value = 1.0;
    this.percWaveUniforms.scanGlow.value = 0.0;
    this.percWaveUniforms.progress12.value = stage >= 2 ? 1.0 : 0.0;
    this.percWaveUniforms.progress23.value = stage >= 3 ? 1.0 : 0.0;

    this.stageGroups.pointCloud.visible = stage === 4;
    this.stageGroups.potemkinFull.visible = stage === 5;
    this.stageGroups.mirrors.visible = stage === 5;
    this.stageGroups.perception3d.visible = stage === 1 || stage === 2 || stage === 3;
    this.skyDome.visible = stage === 5;
    this.orbMesh.visible = false;
  }

  private setActiveCameraChip(preset: CamPresetId): void {
    if (this.activeCamPreset === preset) return;
    this.activeCamPreset = preset;
    for (const b of document.querySelectorAll<HTMLButtonElement>('#camera-bar .cam-chip')) {
      b.dataset.active = b.dataset.cam === preset ? 'true' : 'false';
    }
    this.syncAllClipTabs();
  }

  public jumpToCameraPreset(preset: CamPresetId, animate = true): void {
    this.activeCamPreset = preset;
    for (const b of document.querySelectorAll<HTMLButtonElement>('#camera-bar .cam-chip')) {
      b.dataset.active = b.dataset.cam === preset ? 'true' : 'false';
    }
    this.syncAllClipTabs();

    const camSpec = this.activeManifest?.cameras[preset] ?? {
      pos: [2.35, 1.68, 3.65] as [number, number, number],
      target: [-0.55, 1.45, -3.50] as [number, number, number],
      fovYDeg: 54,
    };

    this.camera.fov = this.computeEffectiveFovY(camSpec.fovYDeg);
    this.camera.updateProjectionMatrix();

    this.camTargetPos.set(...camSpec.pos);
    this.camTargetLook.set(...camSpec.target);

    if (!animate || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      this.camSpringActive = false;
      this.camPosVel.set(0, 0, 0);
      this.camLookVel.set(0, 0, 0);
      this.camera.position.copy(this.camTargetPos);
      this.orbit.target.copy(this.camTargetLook);
      this.orbit.update();
      return;
    }

    // Interruptible velocity-preserving spring retargeting (zero velocity reset on rapid clicks!)
    this.camSpringActive = true;
  }

  private setTourButtonState(playing: boolean): void {
    const btn = document.getElementById('btn-play-tour') as HTMLButtonElement;
    const lbl = document.getElementById('tour-btn-label')!;
    btn.setAttribute('aria-pressed', String(playing));
    lbl.classList.add('morphing');
    window.setTimeout(() => {
      lbl.textContent = playing ? 'Stop' : 'Sequence';
      lbl.classList.remove('morphing');
    }, 65);
  }

  public async playNanoBananaGenerationFlow(sceneId?: string, forceLoad = false): Promise<void> {
    this.stopPipelineTour();
    this.hideStoryPill();
    this.clearViewportCardMorph();
    document.body.classList.remove('hud-ready');
    window.clearTimeout(this.hudReadyTimer);
    this.genIntro.enterBlackScreen();

    // Lazy path: start the intro as soon as the photo is in; build the 3D scene behind it.
    const targetScene = sceneId ?? this.activeSceneId;
    if (forceLoad || targetScene !== this.activeSceneId || this.sceneBuiltFor !== targetScene) {
      const crit = await this.loadSceneCritical(targetScene);
      this.heavyReady = this.buildSceneHeavy(crit);
      this.heavyReady.catch((err) => console.error('[Potemkin] Scene build failed:', err));
    }
    if (!this.activeManifest || !this.activePhotoCanvas) return;

    const heavy = this.heavyReady;
    const prepared = heavy
      .then(async () => {
        await this.waitForStaticIntroWindow();
        // Stage 01 at the hero camera, all pipelines compiled during the static resolved-photo hold
        this.jumpToCameraPreset('hero', false);
        this.setStage(1, { instant: true });
        this.syncAllClipTabs();
        await this.warmUpPipelines();
        // Drain any already-decoded 4K Sento textures right here while the still image is displayed
        while (this.hiResQueue.length > 0 && !this.genIntro.isAnimatingMotion) {
          this.hiResQueue.shift()?.();
          await yieldToMain();
        }
        this.orbit.update();
        this.renderer.render(this.scene, this.camera);
      })
      .catch((err) => console.warn('[Potemkin] warm-up skipped:', err));

    const promptText = SCENE_PROMPTS[this.activeSceneId] ?? this.activeManifest.sceneBrief;

    this.genIntro.play({
      prompt: promptText,
      targetImage: this.activePhotoCanvas,
      imgWidth: this.activePhotoCanvas.width,
      imgHeight: this.activePhotoCanvas.height,
      waitFor: prepared,
      onPhaseChange: (phase) => this.notifyIntroPhase(phase),
      onComplete: (skipped, cardRect) => {
        this.notifyIntroPhase('exiting');
        this.lastFrameTs = performance.now();

        if (skipped) {
          document.body.classList.remove('gen-intro-active');
          this.clearViewportCardMorph();
          this.orbit.update();
          this.syncAllClipTabs();
          this.setStage(5, { announce: true });
          this.renderPipeline.render();
          this.hudReadyTimer = window.setTimeout(() => {
            document.body.classList.add('hud-ready');
          }, 420);
        } else {
          this.beginPostGenerationSequence(cardRect);
        }
      },
    });
  }

  private beginPostGenerationSequence(cardRect: GenCardImageRect | null): void {
    this.tourActive = true;
    this.tourCameraOverridden = false;
    this.camSpringActive = false;
    this.tourStartTs = performance.now();
    this.tourMorphCard = cardRect;
    this.tourHudRevealed = false;

    this.jumpToCameraPreset('hero', false);
    this.setStage(1, { instant: true });
    this.setTourButtonState(true);

    if (cardRect) {
      document.body.classList.add('card-morphing');
      this.applyViewportCardMorph(cardRect, 0);
    } else {
      document.body.classList.remove('gen-intro-active');
      this.tourHudRevealed = true;
      this.showStoryPill('01 / 05', STORY_STEP_COPY[1]);
    }

    this.orbit.update();
    this.renderer.render(this.scene, this.camera);
  }

  public startPipelineTour(): void {
    if (this.genIntro?.isActive) {
      this.genIntro.skip();
      return;
    }
    if (this.tourActive) {
      this.stopPipelineTour();
      return;
    }
    void this.playNanoBananaGenerationFlow();
  }

  public stopPipelineTour(completedNaturally = false): void {
    if (!this.tourActive) return;
    this.tourActive = false;
    this.tourCameraOverridden = false;
    this.tourMorphCard = null;
    document.body.classList.remove('gen-intro-active');
    this.clearViewportCardMorph();
    // Ensure clean resting material/visibility state for whichever stage is currently active
    this.setStage(this.activeStage, { instant: true });
    this.setTourButtonState(false);

    if (completedNaturally) {
      this.showStoryPill('3D LIVE', 'Drag to orbit · WASD to walk · 1–5 to inspect steps', 2500);
    } else {
      this.hideStoryPill();
    }
  }

  private updateTour(now: number): void {
    if (!this.tourActive || !this.activeManifest) return;
    const tSec = (now - this.tourStartTs) / 1000;
    const cams = this.activeManifest.cameras;
    const heroP = new THREE.Vector3(...cams.hero.pos);
    const heroT = new THREE.Vector3(...cams.hero.target);

    const smooth3 = (u: number) => {
      const c = Math.max(0, Math.min(1, u));
      return c * c * (3 - 2 * c);
    };
    // C2-continuous quintic smoothstep for zero-jerk card -> full-viewport expansion
    const smooth5 = (u: number) => {
      const c = Math.max(0, Math.min(1, u));
      return c * c * c * (c * (c * 6 - 15) + 10);
    };

    // 1. Sub-pixel 4:3 card -> full-bleed 3D viewport geometric morph
    if (this.tourMorphCard) {
      if (tSec < TOUR_T.morphEnd) {
        const m = smooth5(tSec / TOUR_T.morphEnd);
        this.applyViewportCardMorph(this.tourMorphCard, m);
        if (!this.tourHudRevealed && m >= 0.56) {
          this.tourHudRevealed = true;
          document.body.classList.remove('gen-intro-active');
          this.syncAllClipTabs();
          this.showStoryPill('01 / 05', STORY_STEP_COPY[1]);
          this.hudReadyTimer = window.setTimeout(() => {
            document.body.classList.add('hud-ready');
          }, 420);
        }
      } else {
        this.tourMorphCard = null;
        this.clearViewportCardMorph();
        if (!this.tourHudRevealed) {
          this.tourHudRevealed = true;
          document.body.classList.remove('gen-intro-active');
          this.syncAllClipTabs();
          this.showStoryPill('01 / 05', STORY_STEP_COPY[1]);
        }
      }
    }

    // 2. Clear 5-step causal 2D -> 3D build-up:
    if (tSec < TOUR_T.depth) {
      if (this.activeStage !== 1) this.setStage(1, { fromTourWave: true });
      if (!this.tourCameraOverridden) this.setActiveCameraChip('hero');
      this.stageGroups.perception3d.visible = true;
      this.stageGroups.pointCloud.visible = false;
      this.stageGroups.potemkinFull.visible = false;
      this.stageGroups.mirrors.visible = false;
      this.skyDome.visible = false;
      this.orbMesh.visible = false;
      this.percWaveUniforms.progress12.value = 0.0;
      this.percWaveUniforms.progress23.value = 0.0;
      this.percWaveUniforms.scanGlow.value = 0.0;
      this.percWaveUniforms.percReveal.value = 1.0;
      if (!this.tourCameraOverridden) {
        if (tSec <= TOUR_T.morphEnd) {
          this.camera.position.copy(heroP);
          this.orbit.target.copy(heroT);
        } else {
          this.applyTourOrbit(tSec);
        }
      }
    } else if (tSec < TOUR_T.normals) {
      if (this.activeStage !== 2) {
        this.setStage(2, { fromTourWave: true });
        this.showStoryPill('02 / 05', STORY_STEP_COPY[2]);
      }
      if (!this.tourCameraOverridden) this.setActiveCameraChip('hero');
      const uWave = Math.min(1, (tSec - TOUR_T.depth) / 1.08);
      this.percWaveUniforms.progress12.value = smooth3(uWave);
      this.percWaveUniforms.progress23.value = 0.0;
      this.percWaveUniforms.scanGlow.value = uWave < 1 ? Math.sin(uWave * Math.PI) : 0.0;
      if (!this.tourCameraOverridden) this.applyTourOrbit(tSec);
    } else if (tSec < TOUR_T.points) {
      if (this.activeStage !== 3) {
        this.setStage(3, { fromTourWave: true });
        this.showStoryPill('03 / 05', STORY_STEP_COPY[3]);
      }
      if (!this.tourCameraOverridden) this.setActiveCameraChip('hero');
      const uWave = Math.min(1, (tSec - TOUR_T.normals) / 1.08);
      this.percWaveUniforms.progress12.value = 1.0;
      this.percWaveUniforms.progress23.value = smooth3(uWave);
      this.percWaveUniforms.scanGlow.value = uWave < 1 ? Math.sin(uWave * Math.PI) : 0.0;
      if (!this.tourCameraOverridden) this.applyTourOrbit(tSec);
    } else if (tSec < TOUR_T.potemkin) {
      if (this.activeStage !== 4) {
        this.setStage(4, { fromTourWave: true });
        this.showStoryPill('04 / 05', STORY_STEP_COPY[4]);
      }
      if (!this.tourCameraOverridden) this.setActiveCameraChip('left');
      const uCross = Math.min(1, (tSec - TOUR_T.points) / 0.8);
      this.percWaveUniforms.scanGlow.value = 0.0;
      this.percWaveUniforms.progress12.value = 1.0;
      this.percWaveUniforms.progress23.value = 1.0;
      this.stageGroups.potemkinFull.visible = false;
      this.stageGroups.mirrors.visible = false;
      this.skyDome.visible = false;
      this.orbMesh.visible = false;
      this.stageGroups.pointCloud.visible = true;
      this.setMeshRevealFactor(0, 0);

      if (uCross < 1) {
        this.stageGroups.perception3d.visible = true;
        this.percWaveUniforms.percReveal.value = 1.0 - smooth3(Math.min(1, uCross / 0.86));
        this.pointCloudOpacity.value = smooth3(uCross);
      } else {
        this.stageGroups.perception3d.visible = false;
        this.percWaveUniforms.percReveal.value = 1.0;
        this.pointCloudOpacity.value = 1.0;
      }
      if (!this.tourCameraOverridden) this.applyTourOrbit(tSec);
    } else if (tSec < TOUR_T.end) {
      if (this.activeStage !== 5) {
        this.setStage(5, { fromTourWave: true });
        this.showStoryPill('05 / 05', STORY_STEP_COPY[5]);
      }
      this.stageGroups.perception3d.visible = false;
      this.stageGroups.potemkinFull.visible = true;
      this.stageGroups.mirrors.visible = true;
      this.orbMesh.visible = false;

      // Spatial fusion: the watertight Potemkin surface materialises near -> far behind a soft glowing
      // crest while each 3D point dissolves the moment the surface under it becomes solid.
      const uFusion = Math.min(1, (tSec - TOUR_T.potemkin) / TOUR_T.fusionDur);
      // Keep skyDome off until the back walls have closed so bright sky doesn't flash through un-fused points
      this.skyDome.visible = uFusion >= 0.84;
      if (uFusion < 1) {
        this.stageGroups.pointCloud.visible = true;
        this.pointCloudOpacity.value = 1.0;
        this.setMeshRevealFactor(smooth5(uFusion), Math.sin(Math.PI * Math.min(1, uFusion * 1.08)) * 0.9);
      } else {
        this.stageGroups.pointCloud.visible = false;
        this.setMeshRevealFactor(1.0, 0);
      }
      if (!this.tourCameraOverridden) {
        this.setActiveCameraChip(tSec < (TOUR_T.potemkin + TOUR_T.end) * 0.5 ? 'right' : 'hero');
        this.applyTourOrbit(tSec);
      }
    } else {
      this.stopPipelineTour(true);
    }
    this.orbit.update();
  }

  public toggleAboutModal(force?: boolean): void {
    const backdrop = document.getElementById('about-backdrop');
    const btn = document.getElementById('btn-about');
    if (!backdrop || !btn) return;
    const isOpen = force !== undefined ? force : backdrop.dataset.open !== 'true';
    backdrop.dataset.open = String(isOpen);
    backdrop.setAttribute('aria-hidden', String(!isOpen));
    backdrop.toggleAttribute('inert', !isOpen);
    btn.setAttribute('aria-expanded', String(isOpen));
    if (isOpen) {
      document.getElementById('btn-close-about')?.focus({ preventScroll: true });
    } else if (backdrop.contains(document.activeElement)) {
      btn.focus({ preventScroll: true });
    }
  }

  private aboutIsOpen(): boolean {
    return document.getElementById('about-backdrop')?.dataset.open === 'true';
  }

  private updateSceneMetricsFooter(): void {
    const m = this.activeManifest;
    const sdf = this.activeSdf?.volume;
    const el = document.getElementById('scene-metrics-readout');
    if (!m || !el) return;
    const sdfTxt = sdf ? `SDF ${sdf.dims.join('×')}` : '';
    const patches = this.worldTokens.length / TOKEN_STRIDE;
    el.textContent = `${m.metrics.potemkinTriangles.toLocaleString()} tris · ${patches} patches · ${sdfTxt}`;
  }

  private toggleCleanHud(): void {
    const btn = document.getElementById('btn-hud-toggle');
    const clean = document.body.classList.toggle('hud-clean');
    btn?.setAttribute('aria-pressed', String(!clean));
  }

  private wireUI(): void {
    const sceneSel = document.getElementById('scene-select') as HTMLSelectElement;
    sceneSel.addEventListener('change', () => {
      this.stopPipelineTour();
      void this.playNanoBananaGenerationFlow(sceneSel.value);
    });

    document.getElementById('btn-play-tour')?.addEventListener('click', () => this.startPipelineTour());
    document.getElementById('btn-hud-toggle')?.addEventListener('click', () => this.toggleCleanHud());

    document.getElementById('btn-about')?.addEventListener('click', () => this.toggleAboutModal());
    document.getElementById('btn-close-about')?.addEventListener('click', () => this.toggleAboutModal(false));
    const backdrop = document.getElementById('about-backdrop');
    backdrop?.addEventListener('click', (ev) => {
      if (ev.target === backdrop) this.toggleAboutModal(false);
    });

    for (const btn of document.querySelectorAll<HTMLButtonElement>('#stage-rail .stage-step')) {
      btn.addEventListener('click', () => {
        this.stopPipelineTour();
        const s = Number(btn.dataset.stage) as StageIndex;
        if (s === 1) this.jumpToCameraPreset('hero', true);
        this.setStage(s, { announce: true });
      });
    }

    for (const btn of document.querySelectorAll<HTMLButtonElement>('#camera-bar .cam-chip')) {
      btn.addEventListener('click', () => {
        if (this.tourActive) this.tourCameraOverridden = true;
        this.jumpToCameraPreset(btn.dataset.cam as CamPresetId, true);
      });
    }

    // rAF-throttled hover probe (desktop fine pointer only; skips while orbiting)
    this.canvas.addEventListener('pointermove', (ev) => {
      if (ev.pointerType !== 'mouse' || this.userOrbiting || document.body.classList.contains('hud-clean')) return;
      this.pendingProbeX = ev.clientX;
      this.pendingProbeY = ev.clientY;
      if (!this.probeScheduled) {
        this.probeScheduled = true;
        requestAnimationFrame(() => {
          this.probeScheduled = false;
          this.flushPointerProbe();
        });
      }
    });

    this.canvas.addEventListener('pointerdown', () => {
      if (this.aboutIsOpen()) this.toggleAboutModal(false);
    });

    // Keyboard shortcuts: Emil Kowalski 0ms instant actions for keys 1-5 + Hold-Space peek
    window.addEventListener('keydown', (ev) => {
      const tag = (ev.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if (ev.code === 'Space') {
        ev.preventDefault();
        if (!ev.repeat && this.stageBeforeSpaceHold === null && this.activeStage !== 1 && !this.aboutIsOpen()) {
          this.stageBeforeSpaceHold = this.activeStage;
          document.body.classList.add('flash-before');
          this.setStage(1, { instant: true });
        }
        return;
      }

      if (ev.key === 'Escape') {
        if (this.genIntro?.isActive) {
          this.genIntro.skip();
          return;
        }
        if (this.aboutIsOpen()) {
          this.toggleAboutModal(false);
        }
        return;
      }

      if (ev.key === '?') {
        this.toggleAboutModal();
        return;
      }

      if (this.aboutIsOpen()) return;

      const k = ev.key.toLowerCase();
      this.keys.add(k);

      if (k >= '1' && k <= '5') {
        if (this.genIntro?.isActive) {
          this.genIntro.skip();
        }
        this.stopPipelineTour();
        this.setStage(Number(k) as StageIndex, { instant: true, announce: true });
      } else if (k === 'h') {
        this.toggleCleanHud();
      }
    });

    window.addEventListener('keyup', (ev) => {
      if (ev.code === 'Space' && this.stageBeforeSpaceHold !== null) {
        const restore = this.stageBeforeSpaceHold;
        this.stageBeforeSpaceHold = null;
        document.body.classList.remove('flash-before');
        this.setStage(restore, { instant: true });
        return;
      }
      this.keys.delete(ev.key.toLowerCase());
    });
  }

  private raycastAtClientXY(clientX: number, clientY: number): THREE.Intersection | null {
    if (this.raycastTargets.length === 0) return null;
    const rect = this.canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1,
      -((clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1,
    );
    this.raycaster.setFromCamera(ndc, this.camera);
    const hits = this.raycaster.intersectObjects(this.raycastTargets, false);
    return hits[0] ?? null;
  }

  private flushPointerProbe(): void {
    if (this.userOrbiting || this.pendingProbeX < 0) return;
    const hit = this.raycastAtClientXY(this.pendingProbeX, this.pendingProbeY);
    const el = document.getElementById('probe-readout')!;
    if (!hit) {
      el.textContent = 'Hover surface to probe metric depth';
      return;
    }
    el.textContent = `${hit.distance.toFixed(2)} m · ${hit.object.name}`;
  }

  private updateCameraSpring(dt: number): void {
    if (!this.camSpringActive) return;
    // Critically-damped spring: a = -omega^2 * (x - target) - 2 * omega * v
    const omega = 7.4;
    const o2 = omega * omega;
    const twoO = 2 * omega;

    const subSteps = 2;
    const subDt = dt / subSteps;

    const stepVec = (curr: THREE.Vector3, target: THREE.Vector3, vel: THREE.Vector3) => {
      const dx = curr.x - target.x;
      const dy = curr.y - target.y;
      const dz = curr.z - target.z;
      vel.x += (-o2 * dx - twoO * vel.x) * subDt;
      vel.y += (-o2 * dy - twoO * vel.y) * subDt;
      vel.z += (-o2 * dz - twoO * vel.z) * subDt;
      curr.x += vel.x * subDt;
      curr.y += vel.y * subDt;
      curr.z += vel.z * subDt;
      return dx * dx + dy * dy + dz * dz + (vel.x * vel.x + vel.y * vel.y + vel.z * vel.z) * 0.02;
    };

    let err = 0;
    for (let s = 0; s < subSteps; s++) {
      err =
        stepVec(this.camera.position, this.camTargetPos, this.camPosVel) +
        stepVec(this.orbit.target, this.camTargetLook, this.camLookVel);
    }
    if (err < 1e-5) {
      this.camera.position.copy(this.camTargetPos);
      this.orbit.target.copy(this.camTargetLook);
      this.camPosVel.set(0, 0, 0);
      this.camLookVel.set(0, 0, 0);
      this.camSpringActive = false;
    }
  }

  private updateWasdWalk(dt: number): void {
    const fwd = (this.keys.has('w') ? 1 : 0) - (this.keys.has('s') ? 1 : 0);
    const right = (this.keys.has('d') ? 1 : 0) - (this.keys.has('a') ? 1 : 0);
    const up = (this.keys.has('e') ? 1 : 0) - (this.keys.has('q') ? 1 : 0);
    if (!fwd && !right && !up) return;

    if (this.tourActive) this.tourCameraOverridden = true;
    this.camSpringActive = false;
    const speed = (this.keys.has('shift') ? 4.2 : 2.1) * dt;
    const lookDir = new THREE.Vector3().subVectors(this.orbit.target, this.camera.position).normalize();
    const rightDir = new THREE.Vector3().crossVectors(lookDir, new THREE.Vector3(0, 1, 0)).normalize();
    const delta = new THREE.Vector3()
      .addScaledVector(lookDir, fwd * speed)
      .addScaledVector(rightDir, right * speed);
    delta.y += up * speed;
    this.camera.position.add(delta);
    this.orbit.target.add(delta);
  }

  private onResize(): void {
    const w = this.canvas.clientWidth || window.innerWidth;
    const h = this.canvas.clientHeight || window.innerHeight;
    this.camera.aspect = w / Math.max(1, h);
    const baseFov = this.activeManifest?.cameras[this.activeCamPreset]?.fovYDeg ?? 54;
    this.camera.fov = this.computeEffectiveFovY(baseFov);
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
    this.syncAllClipTabs();
  }

  /** Smoothly tracks camera focus & optical bokeh so foreground columns blur softly during camera moves. */
  private updateDofForCamera(dt: number, now: number): void {
    const distToTarget = this.camera.position.distanceTo(this.orbit.target);
    const isLuxor = this.activeSceneId === 'luxor_temple';
    this.dofNearEdge.value = isLuxor
      ? Math.max(2.1, Math.min(5.2, distToTarget * 0.46))
      : Math.max(1.55, Math.min(3.22, distToTarget * 0.44));
    this.dofFarEdge.value = Math.max(distToTarget * 1.42, isLuxor ? 18.0 : 10.5);
    this.dofFocalLength.value = isLuxor ? 3.2 : 1.95;

    // Never blur the 3D point cloud! Keep Step 04 points 100% tack-sharp (and zero post-process overhead).
    if (this.activeStage === 4) {
      this.dofBokehScale.value = 0.0;
      return;
    }

    const camDisplace = Number(this.heroProjUniforms.camDisplace.value);
    const isMoving =
      (this.tourActive && (now - this.tourStartTs) / 1000 > TOUR_T.morphEnd) ||
      this.camSpringActive ||
      this.userOrbiting ||
      this.keys.size > 0;
    const mobileScale = window.innerWidth < 640 ? 0.82 : 1.0;

    let targetBokeh = 0.0;
    if (this.activeStage === 1 && camDisplace < 0.10) {
      // Keep the 4:3 card -> 01 First View handoff 100% pixel-identical to the generated photo
      targetBokeh = 0.0;
    } else if (this.stageGroups.pointCloud.visible && Number(this.aoUniforms.meshReveal.value) < 0.45) {
      // Hold crisp points during early 04 -> 05 fusion, then smoothly ramp bokeh in as Potemkin 3D solidifies
      targetBokeh = 0.0;
    } else if (isMoving) {
      // Pronounced creamy optical bokeh on foreground columns sweeping past the lens
      targetBokeh = 5.4 * mobileScale;
    } else if (this.activeStage === 5 || camDisplace >= 0.15) {
      // Subtle grounded optical depth while inspecting the 3D space
      targetBokeh = 3.8 * mobileScale;
    }

    const alpha = 1 - Math.exp(-dt * 7.0);
    this.dofBokehScale.value = Number(this.dofBokehScale.value) + (targetBokeh - Number(this.dofBokehScale.value)) * alpha;
  }

  private onFrame(): void {
    const now = performance.now();
    const dt = Math.min(0.05, (now - this.lastFrameTs) / 1000);
    this.lastFrameTs = now;

    // While the intro is opaque, yield 100% of main-thread & GPU budget to typing and the WebGL2 dot-matrix!
    if (this.genIntro?.isOpaqueCover) {
      return;
    }

    // Lazily swap in one decoded hi-res atlas page per frame, only while the camera is calm
    if (this.hiResQueue.length > 0 && this.isCameraCalm(now)) {
      this.hiResQueue.shift()?.();
    }

    this.updateTour(now);
    this.updateWasdWalk(dt);
    this.updateCameraSpring(dt);

    if (this.activeManifest) {
      const heroPos = this.heroProjUniforms.heroPos.value as THREE.Vector3;
      this.heroProjUniforms.camDisplace.value = this.camera.position.distanceTo(heroPos);
    }

    if (this.giDirty && !this.giInFlight) {
      this.recomputeRadiantGI().catch(() => {});
    }

    this.orbit.update();
    this.updateDofForCamera(dt, now);

    // Direct pass when DoF is inactive (01 First View handoff & crisp 04 Point Cloud); RenderPipeline + DoF otherwise
    if (this.activeStage === 4 || Number(this.dofBokehScale.value) < 0.04) {
      this.renderer.render(this.scene, this.camera);
    } else {
      this.renderPipeline.render();
    }
  }

  private exposeTestApi(): void {
    (window as unknown as Record<string, unknown>).__POTEMKIN_NB3__ = {
      getState: () => ({
        sceneId: this.activeSceneId,
        stage: this.activeStage,
        bounces: this.bounceCount,
        renderMode: Number(this.aoUniforms.renderMode.value),
        aboutOpen: this.aboutIsOpen(),
        dofBokeh: Number(this.dofBokehScale.value),
        mirrorPlanes: this.activeReflectors.length,
        lastGiMs: this.lastGiMs,
        radiantLoaded: Boolean(this.radiantEngine?.isWeightsLoaded),
        patchTokens: this.worldTokens.length / TOKEN_STRIDE,
        sdfDims: this.activeSdf?.volume.dims ?? null,
        potemkinParts: this.activePartNames,
        manifest: this.activeManifest,
        genIntroActive: Boolean(this.genIntro?.isActive),
        genIntroPhase: this.genIntro?.phase ?? 'hidden',
        tourActive: this.tourActive,
      }),
      setStage: (s: StageIndex) => {
        if (this.genIntro?.isActive) this.genIntro.skip();
        this.stopPipelineTour();
        this.setStage(s);
      },
      jumpCamera: (p: CamPresetId) => this.jumpToCameraPreset(p, false),
      toggleAbout: (open?: boolean) => this.toggleAboutModal(open),
      loadScene: (id: string) => this.loadSceneBundle(id),
      startTour: () => this.startPipelineTour(),
      skipIntro: () => this.genIntro?.skip(),
      replayIntro: () => this.playNanoBananaGenerationFlow(),
      hiResPending: () => this.hiResQueue.length,
    };
  }

  /** Camera is static (tour hold windows, or idle user): safe moment for a texture upload. */
  private isCameraCalm(now: number): boolean {
    if (this.userOrbiting || this.camSpringActive || this.keys.size > 0) return false;
    if (!this.tourActive) return true;
    const t = (now - this.tourStartTs) / 1000;
    // Static hero-camera holds after the card morph and after each perception wave settles
    return (t > 1.45 && t < 2.1) || (t > 3.3 && t < 4.2) || (t > 5.4 && t < 6.3);
  }

  /**
   * One continuous camera path across Steps 01 -> 05 (after the 4:3 card finishes expanding):
   *   - Steps 01 -> 03 (`morphEnd` -> `points`): slow, smooth orbital rotation around the focal target so
   *     the 2D view, metric depth wave, and surface normals visibly come alive in 3D before the point cloud.
   *   - Steps 04 -> 05 (`points` -> `end`): flows seamlessly along the same leftward direction through
   *     Left parallax -> Right walkthrough -> back to Hero with zero velocity kink.
   */
  private applyTourOrbit(tSec: number): void {
    const cams = this.activeManifest!.cameras;
    const v = (p: [number, number, number]) => new THREE.Vector3(...p);
    const heroP = v(cams.hero.pos), heroT = v(cams.hero.target);
    const leftP = v(cams.left.pos), leftT = v(cams.left.target);
    const rightP = v(cams.right.pos), rightT = v(cams.right.target);

    // Gentle rotated waypoint reached at the start of Step 04 Point Cloud (pure slow azimuth orbit)
    const offset = heroP.clone().sub(heroT);
    const leftOffset = leftP.clone().sub(leftT);
    const heroAz = Math.atan2(offset.x, offset.z);
    const leftAz = Math.atan2(leftOffset.x, leftOffset.z);
    let dAz = leftAz - heroAz;
    while (dAz > Math.PI) dAz -= Math.PI * 2;
    while (dAz < -Math.PI) dAz += Math.PI * 2;
    const slowRotAngle = Math.max(-0.26, Math.min(0.26, dAz * 0.34));
    const rotatedOffset = offset.clone().applyAxisAngle(new THREE.Vector3(0, 1, 0), slowRotAngle);
    const slowRotP = heroT.clone().add(rotatedOffset);
    const slowRotT = new THREE.Vector3().lerpVectors(heroT, leftT, 0.22);

    const midLeftP = new THREE.Vector3().lerpVectors(heroP, leftP, 0.72);
    const midLeftT = new THREE.Vector3().lerpVectors(heroT, leftT, 0.72);

    if (!this.tourPosCurve || this.tourCurveScene !== this.activeSceneId) {
      this.tourPosCurve = new THREE.CatmullRomCurve3(
        [heroP, slowRotP, midLeftP, rightP, heroP.clone()],
        false,
        'centripetal',
      );
      this.tourTgtCurve = new THREE.CatmullRomCurve3(
        [heroT, slowRotT, midLeftT, rightT, heroT.clone()],
        false,
        'centripetal',
      );
      this.tourCurveScene = this.activeSceneId;
    }

    // Map wall-clock time smoothly onto curve parameter u in [0, 1]:
    //   - `morphEnd -> points` (5.0s, Steps 01-03): slow gentle rotation covering curve segment [0.00 -> 0.24]
    //   - `points -> end` (8.85s, Steps 04-05): continuous glide covering curve segment [0.24 -> 1.00]
    const t0 = TOUR_T.morphEnd;
    const dur13 = TOUR_T.points - t0;
    const dur45 = TOUR_T.end - TOUR_T.points;
    let curveU: number;
    if (tSec <= TOUR_T.points) {
      const a = Math.max(0, Math.min(1, (tSec - t0) / dur13));
      // Zero initial velocity at morphEnd -> matches incoming Step 04 slope (0.0768/s) at points!
      const easedA = a * a * (1.4 - 0.4 * a);
      curveU = 0.24 * easedA;
    } else {
      const b = Math.max(0, Math.min(1, (tSec - TOUR_T.points) / dur45));
      // C1-continuous slope match at b=0 (0.0769/s) -> zero-velocity settle at b=1
      const s5 = b * b * b * (b * (b * 6 - 15) + 10);
      const blend = 0.72 * s5 + 0.28 * (1 - Math.pow(1 - b, 3.2));
      curveU = 0.24 + 0.76 * blend;
    }

    this.tourPosCurve.getPoint(Math.max(0, Math.min(1, curveU)), this.camera.position);
    this.tourTgtCurve!.getPoint(Math.max(0, Math.min(1, curveU)), this.orbit.target);
  }
}

new PotemkinSeeingSpace();
