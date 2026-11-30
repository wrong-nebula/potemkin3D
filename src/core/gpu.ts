/* Modified from Patch Trompe by the Potemkin contributors; see NOTICE and PROVENANCE.md. */
import * as THREE from 'three';

/** Shared WebGL2 renderer plus helpers for full-screen passes and render-target readback. */
export class Gpu {
  readonly renderer: THREE.WebGLRenderer;
  private readonly quadScene = new THREE.Scene();
  private readonly quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly quad: THREE.Mesh;

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true,
      powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(1);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
    this.quad.frustumCulled = false;
    this.quadScene.add(this.quad);
  }

  /**
   * Draw a full-screen shader into `target` (null = canvas). Clears first unless `clear` is false.
   * @param layer which layer, when `target` is an array of textures
   */
  pass(material: THREE.Material, target: THREE.WebGLRenderTarget | null, clear = true, layer = 0) {
    const r = this.renderer;
    this.quad.material = material;
    const prevTarget = r.getRenderTarget();
    const prevLayer = r.getActiveCubeFace();
    const prevClear = r.autoClear;
    r.autoClear = clear;
    r.setRenderTarget(target, layer);
    r.render(this.quadScene, this.quadCam);
    r.setRenderTarget(prevTarget, prevLayer);
    r.autoClear = prevClear;
  }

  /** Render a scene into a target with an optional clear colour. */
  draw(scene: THREE.Scene, camera: THREE.Camera, target: THREE.WebGLRenderTarget | null, clear: THREE.ColorRepresentation | null = 0x000000, clearAlpha = 0,
    layer = 0) {
    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const prevLayer = r.getActiveCubeFace();
    const prevClear = r.autoClear;
    const prevColor = r.getClearColor(new THREE.Color());
    const prevAlpha = r.getClearAlpha();
    r.setRenderTarget(target, layer);
    if (clear !== null) {
      r.setClearColor(clear, clearAlpha);
      r.clear(true, true, true);
    }
    r.autoClear = false;
    r.render(scene, camera);
    r.autoClear = prevClear;
    r.setClearColor(prevColor, prevAlpha);
    r.setRenderTarget(prevTarget, prevLayer);
  }

  private syncTarget?: THREE.WebGLRenderTarget;
  private readonly syncPixel = new Uint8Array(4);

  /**
   * Wait for every GPU command issued so far (a one-texel readback; the command stream runs in order). Only for
   * profiling (core/profile.ts), to charge GPU work to the stage that issued it rather than to the next readback.
   */
  sync(target?: THREE.WebGLRenderTarget) {
    // a read from a target with work pending on it waits for that work, and the GPU runs commands in order
    if (target && !(target as THREE.WebGLArrayRenderTarget).isWebGLArrayRenderTarget) {
      const half = target.texture.type === THREE.HalfFloatType || target.texture.type === THREE.FloatType;
      this.renderer.readRenderTargetPixels(target, 0, 0, 1, 1, half ? this.syncFloat : this.syncPixel);
      return;
    }
    this.syncTarget ??= new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false });
    this.renderer.readRenderTargetPixels(this.syncTarget, 0, 0, 1, 1, this.syncPixel);
  }
  private readonly syncFloat = new Float32Array(4);

  /** RGBA8 readback. Rows come back bottom-up (GL order); `topDown` flips them to image order. */
  readU8(rt: THREE.WebGLRenderTarget, index = 0, topDown = true): Uint8ClampedArray {
    if (this.renderer.getContext().isContextLost()) throw new Error('WebGL context lost');
    const { width: w, height: h } = rt;
    const buf = new Uint8Array(w * h * 4);
    this.renderer.readRenderTargetPixels(rt, 0, 0, w, h, buf, undefined, index);
    return new Uint8ClampedArray(topDown ? flipRows(buf, w, h, 4).buffer : buf.buffer);
  }

  readF32(rt: THREE.WebGLRenderTarget, index = 0, topDown = true): Float32Array {
    if (this.renderer.getContext().isContextLost()) throw new Error('WebGL context lost');
    const { width: w, height: h } = rt;
    const buf = new Float32Array(w * h * 4);
    this.renderer.readRenderTargetPixels(rt, 0, 0, w, h, buf, undefined, index);
    return topDown ? flipRows(buf, w, h, 4) : buf;
  }
}

export function flipRows<T extends Uint8Array | Float32Array>(src: T, w: number, h: number, ch: number): T {
  const out = new (src.constructor as { new(n: number): T })(src.length);
  const row = w * ch;
  for (let y = 0; y < h; y++) out.set(src.subarray(y * row, (y + 1) * row), (h - 1 - y) * row);
  return out;
}

export function floatTarget(w: number, h: number, opts: { count?: number; half?: boolean; linear?: boolean; depth?: boolean } = {}) {
  const filter = opts.linear ? THREE.LinearFilter : THREE.NearestFilter;
  return new THREE.WebGLRenderTarget(w, h, {
    count: opts.count ?? 1,
    type: opts.half ? THREE.HalfFloatType : THREE.FloatType,
    format: THREE.RGBAFormat,
    minFilter: filter,
    magFilter: filter,
    depthBuffer: opts.depth ?? false,
    generateMipmaps: false,
  });
}

export function byteTarget(w: number, h: number, opts: { count?: number; depth?: boolean; linear?: boolean } = {}) {
  const filter = opts.linear === false ? THREE.NearestFilter : THREE.LinearFilter;
  return new THREE.WebGLRenderTarget(w, h, {
    count: opts.count ?? 1,
    type: THREE.UnsignedByteType,
    format: THREE.RGBAFormat,
    minFilter: filter,
    magFilter: filter,
    depthBuffer: opts.depth ?? false,
    generateMipmaps: false,
  });
}

export const FULLSCREEN_VERT = /* glsl */ `
out vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

/** A ShaderMaterial for full-screen passes (GLSL3; declare your own `out` variables). */
export function passMaterial(fragmentShader: string, uniforms: Record<string, THREE.IUniform>) {
  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: FULLSCREEN_VERT,
    fragmentShader,
    uniforms,
    depthTest: false,
    depthWrite: false,
  });
}
