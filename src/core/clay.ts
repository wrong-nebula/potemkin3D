/* Modified from Patch Trompe by the Potemkin contributors; see NOTICE and PROVENANCE.md. */
import * as THREE from 'three';
import { byteTarget, floatTarget, passMaterial, type Gpu } from './gpu';
import type { Level } from './scene';
import { faceCurvature, faceOpenness } from './surface-weights';

/** How unpainted geometry is rendered into the guide views sent to image models. */
export type GuideMode = 'clay' | 'semantic-ao';

/** Muted fallback linear-RGB palette used only when a multi-part GLB gave every part the same default colour. */
const FALLBACK_SEMANTIC_PALETTE: readonly [number, number, number][] = [
  [0.18, 0.34, 0.33], // slate teal
  [0.24, 0.25, 0.27], // charcoal iron
  [0.52, 0.54, 0.57], // machined steel
  [0.58, 0.42, 0.18], // antique bronze
  [0.64, 0.34, 0.22], // oxidized copper
  [0.36, 0.44, 0.34], // olive mineral
  [0.72, 0.67, 0.56], // enamel / parchment
  [0.44, 0.34, 0.30], // warm stone / clay
];

/**
 * Compute per-vertex linear RGB colours for `semantic-ao` guide mode: combines each semantic part's base colour
 * (or white when an embedded `baseColorMap` texture supplies colour) with 3D geometric openness (occlusion) and
 * convex normal-cycle curvature so image models see exact material boundaries, recessed crevices and sharp ridges.
 */
export function buildSemanticAoVertexColors(
  level: Pick<Level, 'geometry' | 'bvh' | 'bounds' | 'labels' | 'partBaseColors' | 'surfaceWeights'>,
  opts: { useWhiteBase?: boolean; applyAo?: boolean } = {},
): Float32Array {
  const g = level.geometry;
  const pos = g.getAttribute('position').array;
  const labelAttr = g.getAttribute('label')?.array;
  const vertCount = Math.floor(pos.length / 3);
  const tris = Math.floor(vertCount / 3);
  const out = new Float32Array(vertCount * 3);

  const radius = Math.max(0.1, level.bounds.getSize(new THREE.Vector3()).length() * 0.5);
  const applyAo = opts.applyAo !== false;
  let openness: Float32Array | undefined;
  let curvature: Float32Array | undefined;
  if (applyAo) {
    if (level.surfaceWeights && level.surfaceWeights.openness.length === tris) {
      openness = level.surfaceWeights.openness;
      curvature = level.surfaceWeights.curvature;
    } else {
      openness = faceOpenness(pos, level.bvh, { radius: Math.max(0.25, Math.min(2.5, 0.85 * radius)) }).value;
      curvature = faceCurvature(pos, { scale: 1.5 / Math.max(0.25, Math.min(2, radius)) }).value;
    }
  }

  // Detect whether multi-part GLB left every part at an identical default factor (e.g. all white); if so, assign distinct muted hues.
  const rawCols = level.partBaseColors ?? [];
  let distinctColors = false;
  if (rawCols.length > 1) {
    const c0 = rawCols[0];
    distinctColors = rawCols.some((c) => Math.abs(c[0] - c0[0]) + Math.abs(c[1] - c0[1]) + Math.abs(c[2] - c0[2]) > 0.04);
  }

  for (let t = 0; t < tris; t++) {
    const lab = labelAttr ? Math.max(0, Math.round(labelAttr[3 * t])) : 0;
    let r = 1, gg = 1, b = 1;
    if (!opts.useWhiteBase) {
      const src = distinctColors && rawCols[lab]
        ? rawCols[lab]
        : rawCols.length === 1 && rawCols[0]
          ? rawCols[0]
          : FALLBACK_SEMANTIC_PALETTE[lab % FALLBACK_SEMANTIC_PALETTE.length];
      r = src[0]; gg = src[1]; b = src[2];
    }
    const aoMul = openness ? 0.64 + 0.36 * openness[t] : 1.0;
    const ridgeMul = curvature ? 0.14 * Math.min(1, curvature[t]) : 0.0;
    // Keep guide shading hue-preserving so warm metallic zones (bronze/copper) stay vivid on thin curved rims.
    const gain = aoMul + ridgeMul;
    const cr = Math.min(1, Math.max(0, r * gain));
    const cg = Math.min(1, Math.max(0, gg * gain));
    const cb = Math.min(1, Math.max(0, b * gain));
    for (let k = 0; k < 3; k++) {
      const o = (3 * t + k) * 3;
      out[o] = cr;
      out[o + 1] = cg;
      out[o + 2] = cb;
    }
  }
  return out;
}

/** Lighting for the gray "clay" renders the image models see. Directions are in world space (Y up). */
export interface Lighting {
  /** Preset name, kept with saved runs so a top-up paints in the same light. */
  name?: string;
  /** Sun azimuth in degrees (0 = sun to the +Z side, 90 = +X side) and elevation above the horizon. */
  sunAzimuth: number;
  sunElevation: number;
  sunIntensity: number;
  skyIntensity: number;
  /** Fill from the side opposite the sun, standing in for bounce light (share of sun intensity). */
  bounce: number;
  exposure: number;
  /** Background colour (sky) in linear RGB. */
  sky: [number, number, number];
  /**
   * Paint under soft overcast light: the sun casts no shadows and only shapes the faces a little. The models then
   * paint near-albedo textures, and shadows come from real lighting at display time instead of being baked in.
   */
  overcast?: boolean;
  /**
   * The sun is out but does not shine into view: it lights what is outside and the room takes its light from the sky
   * and from bounce, so the render has no sunbeams and no sunlit patches for the models to paint into the texture.
   */
  indirect?: boolean;
}

export const OUTDOOR: Lighting = { name: 'outdoor', sunAzimuth: 45, sunElevation: 50, sunIntensity: 2.7, skyIntensity: 2.1, bounce: 0.35,
  exposure: 1.0, sky: [0.36, 0.55, 0.86] };
export const OVERCAST: Lighting = { name: 'overcast', sunAzimuth: 45, sunElevation: 65, sunIntensity: 0.9, skyIntensity: 3.1, bounce: 0.2,
  exposure: 1.0, sky: [0.62, 0.68, 0.78], overcast: true };
export const INDOOR: Lighting = { name: 'indoor', sunAzimuth: 200, sunElevation: 35, sunIntensity: 4.5, skyIntensity: 1.6, bounce: 0.45,
  exposure: 1.2, sky: [0.5, 0.6, 0.75] };

/** A sunny day seen from a room the sun does not reach into: the sun nearly overhead, the room lit by sky and bounce. */
export const INDOOR_SOFT: Lighting = { name: 'indoor-soft', sunAzimuth: 200, sunElevation: 84, sunIntensity: 4.0, skyIntensity: 2.3, bounce: 0.3,
  exposure: 1.25, sky: [0.5, 0.6, 0.75], indirect: true };

/** Neutral grey softbox studio lighting for discrete `--mode object` assets: zero blue sky tint and identical neutral grey backdrop across all angles. */
export const STUDIO: Lighting = { name: 'studio', sunAzimuth: 45, sunElevation: 58, sunIntensity: 0.75, skyIntensity: 2.55, bounce: 0.30,
  exposure: 0.98, sky: [0.38, 0.38, 0.38], overcast: true };

export function sunDirection(l: Lighting): THREE.Vector3 {
  const az = THREE.MathUtils.degToRad(l.sunAzimuth);
  const el = THREE.MathUtils.degToRad(l.sunElevation);
  // direction the light travels (from the sun into the scene)
  return new THREE.Vector3(-Math.sin(az) * Math.cos(el), -Math.sin(el), -Math.cos(az) * Math.cos(el)).normalize();
}

/** Screen-space ambient occlusion from the view's world-position/normal buffers. */
const AO_FRAG = /* glsl */ `
uniform sampler2D gPos;
uniform sampler2D gNrm;
uniform mat4 viewProj;
uniform vec3 camPos;
uniform float radius;
uniform vec3 kernel[16];
in vec2 vUv;
layout(location = 0) out vec4 outAO;
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
void main() {
  vec4 P = texture(gPos, vUv);
  vec4 N = texture(gNrm, vUv);
  if (N.a < 0.5) { outAO = vec4(1.0); return; }
  vec3 n = normalize(N.xyz);
  float a = hash(gl_FragCoord.xy) * 6.2831853;
  vec3 t = normalize(abs(n.y) < 0.99 ? cross(n, vec3(0.0, 1.0, 0.0)) : cross(n, vec3(1.0, 0.0, 0.0)));
  vec3 b = cross(n, t);
  vec3 tr = t * cos(a) + b * sin(a);
  vec3 br = cross(n, tr);
  float occ = 0.0;
  for (int i = 0; i < 16; i++) {
    vec3 k = kernel[i];
    vec3 s = P.xyz + (tr * k.x + br * k.y + n * k.z) * radius;
    vec4 c = viewProj * vec4(s, 1.0);
    if (c.w <= 0.0) continue;
    vec2 suv = c.xy / c.w * 0.5 + 0.5;
    if (any(lessThan(suv, vec2(0.0))) || any(greaterThan(suv, vec2(1.0)))) continue;
    vec4 q = texture(gPos, suv);
    if (q.w > 0.0 && q.w < length(s - camPos) - 0.03) {
      occ += smoothstep(0.0, 1.0, radius / max(length(q.xyz - P.xyz), 1e-3));
    }
  }
  float ao = clamp(1.0 - occ / 16.0, 0.0, 1.0);
  outAO = vec4(ao, ao, ao, 1.0);
}`;

const BLUR_FRAG = /* glsl */ `
uniform sampler2D src;
uniform vec2 texel;
in vec2 vUv;
layout(location = 0) out vec4 outColor;
void main() {
  float s = 0.0;
  for (int y = -2; y <= 2; y++) for (int x = -2; x <= 2; x++) s += texture(src, vUv + vec2(x, y) * texel).r;
  outColor = vec4(vec3(s / 25.0), 1.0);
}`;

const OUTPUT_FRAG = /* glsl */ `
#include <tonemapping_pars_fragment>
uniform sampler2D src;
uniform sampler2D ao;
uniform float aoStrength;
in vec2 vUv;
layout(location = 0) out vec4 outColor;
void main() {
  vec3 c = texture(src, vUv).rgb * mix(1.0, texture(ao, vUv).r, aoStrength);
  c = NeutralToneMapping(c);
  outColor = vec4(sRGBTransferOETF(vec4(c, 1.0)).rgb, 1.0);
}`;

function aoKernel(): THREE.Vector3[] {
  let seed = 3;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  return Array.from({ length: 16 }, (_, i) => {
    const v = new THREE.Vector3(rnd() * 2 - 1, rnd() * 2 - 1, rnd()).normalize();
    const s = i / 16;
    return v.multiplyScalar(0.15 + 0.85 * s * s);
  });
}

/** Renders the level as lit clay (sun + sky + bounce + shadows + AO), tone-mapped to sRGB 8-bit. */
export class ClayRenderer {
  readonly scene = new THREE.Scene();
  readonly mesh: THREE.Mesh;
  readonly material: THREE.MeshStandardMaterial;
  private readonly sun = new THREE.DirectionalLight(0xfff4e6, 3);
  private readonly fill = new THREE.DirectionalLight(0xdfe6f0, 1);
  private readonly hemi = new THREE.HemisphereLight(0xc4d6f2, 0xa09e9a, 1);
  private hdr: THREE.WebGLRenderTarget;
  private aoRaw: THREE.WebGLRenderTarget;
  private aoBlur: THREE.WebGLRenderTarget;
  private readonly skyColor = new THREE.Color();
  private readonly output: THREE.ShaderMaterial;
  private readonly aoMat: THREE.ShaderMaterial;
  private readonly blurMat: THREE.ShaderMaterial;
  lighting: Lighting;
  guideMode: GuideMode = 'clay';
  private customGuideMap: THREE.Texture | null = null;
  private customGuideApplyAo = true;
  private semanticAoColors: Float32Array | null = null;
  private semanticAoWhiteBase = false;

  constructor(private readonly gpu: Gpu, private readonly level: Level, lighting: Lighting = OUTDOOR, size = 1024, guide: GuideMode = 'clay') {
    this.material = new THREE.MeshStandardMaterial({ color: 0xc8c8c8, roughness: 0.92, metalness: 0, side: THREE.DoubleSide });
    this.mesh = new THREE.Mesh(level.geometry, this.material);
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
    this.scene.add(this.mesh, this.sun, this.sun.target, this.fill, this.fill.target, this.hemi);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(4096, 4096);
    this.sun.shadow.bias = -0.0003;
    this.sun.shadow.normalBias = 0.03;
    this.sun.shadow.radius = 2;
    this.hdr = this.makeHdr(size);
    this.aoRaw = byteTarget(size, size);
    this.aoBlur = byteTarget(size, size);
    const objRadius = Math.max(0.1, level.bounds.getSize(new THREE.Vector3()).length() * 0.5);
    const ssaoRadius = THREE.MathUtils.clamp(objRadius * 0.35, 0.12, 0.9);
    this.output = passMaterial(OUTPUT_FRAG, { src: { value: null }, ao: { value: null }, aoStrength: { value: 0.85 },
      toneMappingExposure: { value: 1 } });
    this.aoMat = passMaterial(AO_FRAG, { gPos: { value: null }, gNrm: { value: null }, viewProj: { value: new THREE.Matrix4() },
      camPos: { value: new THREE.Vector3() }, radius: { value: ssaoRadius }, kernel: { value: aoKernel() } });
    this.blurMat = passMaterial(BLUR_FRAG, { src: { value: null }, texel: { value: new THREE.Vector2(1 / size, 1 / size) } });
    this.lighting = lighting;
    this.setLighting(lighting);
    if (guide !== 'clay') this.setGuide(guide);
  }

  /**
   * Switch unpainted guide rendering between plain grey `'clay'` and `'semantic-ao'` (glTF part colours or embedded
   * base-colour map modulated by 3D openness/AO and convex curvature).
   */
  setGuide(mode: GuideMode, opts: { map?: THREE.Texture | null; applyAo?: boolean } = {}) {
    this.guideMode = mode;
    if (opts.map !== undefined) this.customGuideMap = opts.map;
    if (opts.applyAo !== undefined) this.customGuideApplyAo = opts.applyAo;
    const g = this.level.geometry;
    if (mode === 'clay') {
      if (g.getAttribute('color')) g.deleteAttribute('color');
      this.material.color.setHex(0xc8c8c8);
      this.material.map = null;
      this.material.vertexColors = false;
      this.material.needsUpdate = true;
      return;
    }
    const activeMap = this.customGuideMap ?? this.level.baseColorMap ?? null;
    const useWhiteBase = Boolean(activeMap);
    const applyAo = this.customGuideMap ? this.customGuideApplyAo : true;
    this.material.color.setHex(0xffffff);
    this.material.map = activeMap;
    if (!applyAo && useWhiteBase) {
      if (g.getAttribute('color')) g.deleteAttribute('color');
      this.material.vertexColors = false;
    } else {
      if (!this.semanticAoColors || this.semanticAoWhiteBase !== useWhiteBase || this.semanticAoColors.length !== g.getAttribute('position').count * 3) {
        this.semanticAoColors = buildSemanticAoVertexColors(this.level, { useWhiteBase, applyAo });
        this.semanticAoWhiteBase = useWhiteBase;
      }
      g.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(this.semanticAoColors), 3));
      this.material.vertexColors = true;
    }
    this.material.needsUpdate = true;
  }

  private makeHdr(size: number) {
    const t = floatTarget(size, size, { half: true, depth: true, linear: true });
    t.samples = 4;
    return t;
  }

  setLighting(l: Lighting) {
    this.lighting = l;
    const sphere = this.level.geometry.boundingSphere!;
    const dir = sunDirection(l);
    this.sun.intensity = l.sunIntensity;
    this.sun.position.copy(sphere.center).addScaledVector(dir, -sphere.radius * 2);
    this.sun.target.position.copy(sphere.center);
    const fillDir = new THREE.Vector3(-dir.x, Math.min(-0.2, dir.y * 0.3), -dir.z).normalize();
    this.fill.intensity = l.sunIntensity * l.bounce;
    this.fill.position.copy(sphere.center).addScaledVector(fillDir, -sphere.radius * 2);
    this.fill.target.position.copy(sphere.center);
    const cam = this.sun.shadow.camera as THREE.OrthographicCamera;
    cam.left = cam.bottom = -sphere.radius;
    cam.right = cam.top = sphere.radius;
    cam.near = 0.1;
    cam.far = sphere.radius * 4;
    cam.updateProjectionMatrix();
    this.sun.castShadow = !l.overcast;
    this.sun.shadow.needsUpdate = true;
    const neutralStudio = Math.abs(l.sky[0] - l.sky[1]) < 0.01 && Math.abs(l.sky[1] - l.sky[2]) < 0.01;
    this.sun.color.setHex(neutralStudio ? 0xffffff : 0xfff4e6);
    this.fill.color.setHex(neutralStudio ? 0xf2f2f2 : 0xdfe6f0);
    this.hemi.color.setHex(neutralStudio ? 0xf6f6f6 : 0xc4d6f2);
    this.hemi.groundColor.setHex(neutralStudio ? 0xc2c2c2 : 0xa09e9a);
    this.hemi.intensity = l.skyIntensity;
    this.skyColor.setRGB(...l.sky);
    this.output.uniforms.toneMappingExposure.value = l.exposure;
  }

  /**
   * Render the clay view for `camera` into an sRGB byte target. `gbuf` (world position + distance, normal) from
   * the same camera enables ambient occlusion.
   */
  render(camera: THREE.Camera, out: THREE.WebGLRenderTarget, gbuf?: { pos: THREE.Texture; nrm: THREE.Texture }) {
    if (this.hdr.width !== out.width) {
      for (const t of [this.hdr, this.aoRaw, this.aoBlur]) t.dispose();
      this.hdr = this.makeHdr(out.width);
      this.aoRaw = byteTarget(out.width, out.height);
      this.aoBlur = byteTarget(out.width, out.height);
      this.blurMat.uniforms.texel.value.set(1 / out.width, 1 / out.height);
    }
    this.gpu.renderer.toneMappingExposure = this.lighting.exposure;
    this.gpu.draw(this.scene, camera, this.hdr, this.skyColor, 1);
    if (gbuf) {
      const u = this.aoMat.uniforms;
      u.gPos.value = gbuf.pos;
      u.gNrm.value = gbuf.nrm;
      u.viewProj.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      u.camPos.value.setFromMatrixPosition(camera.matrixWorld);
      this.gpu.pass(this.aoMat, this.aoRaw);
      this.blurMat.uniforms.src.value = this.aoRaw.texture;
      this.gpu.pass(this.blurMat, this.aoBlur);
    } else {
      this.gpu.draw(new THREE.Scene(), camera, this.aoBlur, 0xffffff, 1);
    }
    this.output.uniforms.src.value = this.hdr.texture;
    this.output.uniforms.ao.value = this.aoBlur.texture;
    this.gpu.pass(this.output, out);
  }

  /**
   * Tint one part pink in the clay renders (to ask a vision model what it is), or go back to plain clay with null.
   * The tint is a vertex colour that exists only while a part is highlighted, so exports never carry it.
   */
  setHighlight(part: number | null) {
    const g = this.level.geometry;
    if (part === null) {
      if (this.guideMode !== 'clay') {
        this.setGuide(this.guideMode);
        return;
      }
      if (!g.getAttribute('color')) return;
      g.deleteAttribute('color');
      this.material.vertexColors = false;
      this.material.needsUpdate = true;
      return;
    }
    this.material.map = null;
    this.material.color.setHex(0xc8c8c8);
    const label = g.getAttribute('label');
    let color = g.getAttribute('color') as THREE.BufferAttribute | undefined;
    if (!color) {
      color = new THREE.Float32BufferAttribute(new Float32Array(label.count * 3), 3);
      g.setAttribute('color', color);
      this.material.vertexColors = true;
      this.material.needsUpdate = true;
    }
    for (let v = 0; v < label.count; v++) {
      const on = Math.round(label.getX(v)) === part;
      color.setXYZ(v, 1, on ? 0.1 : 1, on ? 0.55 : 1);
    }
    color.needsUpdate = true;
  }

  makeTarget(size: number) {
    return byteTarget(size, size, { linear: false });
  }

  dispose() {
    this.material.dispose(); this.output.dispose(); this.aoMat.dispose(); this.blurMat.dispose();
    this.hdr.dispose(); this.aoRaw.dispose(); this.aoBlur.dispose(); this.sun.shadow.dispose();
  }
}
