// SPDX-License-Identifier: Apache-2.0
// Deliberate, locked 60-120fps 4-beat in-browser Nano Banana 3 generation choreography:
//   Beat 1 (`input`)      : Pure #000000 black screen -> centered prompt input bar glides in alone.
//   Beat 2 (`typing`)     : Multi-line scene prompt fills at a silky, jitter-free cadence; Send clicks (`submitting`).
//   Beat 3 (`creating`)   : Input docks smoothly downward as the 4:3 card opens above it and generates
//                           the scene via a zero-reflow WebGL2 tilted RGB phosphor-triad dot-matrix shader.
//   Beat 4 (`resolved`)   : Crisp generated First View holds briefly (static pause for GPU pipeline warm-up),
//                           then hands off its exact CSS rect so the live 3D viewport morphs seamlessly.

export interface GenCardImageRect {
  cx: number;
  cy: number;
  width: number;
  height: number;
  radius: number;
}

export type GenIntroPhase = 'black' | 'input' | 'typing' | 'submitting' | 'creating' | 'resolved' | 'exiting' | 'hidden';

export interface GenIntroRunOptions {
  prompt: string;
  targetImage: TexImageSource;
  imgWidth: number;
  imgHeight: number;
  /**
   * Resolves when the lazily-built Potemkin 3D scene is fully assembled and its GPU pipelines are warm.
   * The finished image holds on screen ("Expanding into 3D scene…") until then, so the morph never hitches.
   */
  waitFor?: Promise<unknown>;
  /** Fires on phase transitions so the host can schedule GPU work strictly during static pauses. */
  onPhaseChange?: (phase: GenIntroPhase) => void;
  /** Called when skipped or when the crisp generated 4:3 image is ready to morph into full-screen 3D. */
  onComplete: (skipped: boolean, cardRect: GenCardImageRect | null) => void;
}

// 4:3-proportional padding (16px : 12px = 4 : 3) so the inner generated image rectangle is strictly 4:3!
const CARD_PAD_X_CSS = 16;
const CARD_PAD_Y_CSS = 12;
const CARD_RESOLVED_RADIUS_CSS = 28;

const VERT_SRC = `#version 300 es
precision highp float;
const vec2 POS[3] = vec2[3](
  vec2(-1.0, -1.0),
  vec2( 3.0, -1.0),
  vec2(-1.0,  3.0)
);
out vec2 vUv;
void main() {
  vec2 p = POS[gl_VertexID];
  vUv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

const FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform vec2 uRes;
uniform float uDpr;
uniform float uTime;
uniform float uProgress;
uniform sampler2D uPhoto;

float sdRoundedBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

void main() {
  vec2 fragPx = vUv * uRes;
  vec2 centerPx = uRes * 0.5;
  vec2 pad = vec2(${CARD_PAD_X_CSS.toFixed(1)}, ${CARD_PAD_Y_CSS.toFixed(1)}) * uDpr;
  float coalesce = smoothstep(0.80, 0.992, uProgress);

  float rad = mix(38.0, ${CARD_RESOLVED_RADIUS_CSS.toFixed(1)}, coalesce) * uDpr;
  float feather = mix(24.0, 1.25, coalesce) * uDpr;
  vec2 halfBox = centerPx - pad;

  float dBox = sdRoundedBox(fragPx - centerPx, halfBox, rad);
  float cardMask = 1.0 - smoothstep(-feather, 1.25 * uDpr, dBox);
  if (cardMask <= 0.001) {
    fragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  vec2 innerSize = max(uRes - 2.0 * pad, vec2(1.0));
  vec2 cardUv = clamp((fragPx - pad) / innerSize, 0.0, 1.0);
  vec2 photoUv = vec2(cardUv.x, 1.0 - cardUv.y);
  vec3 targetRgb = texture(uPhoto, photoUv).rgb;

  // Fast exit once fully coalesced (static resolved hold)
  if (coalesce >= 0.999) {
    fragColor = vec4(targetRgb * cardMask, 1.0);
    return;
  }

  // Tilted (-19 deg) RGB phosphor-triad dot lattice (~104 dots across card width)
  const float ca = 0.94551858;
  const float sa = -0.32556815;
  mat2 rot = mat2(ca, -sa, sa, ca);
  float pitch = max(5.2 * uDpr, innerSize.x / 104.0);
  vec2 gridP = (rot * (fragPx - centerPx)) / pitch;
  vec2 cellId = floor(gridP);
  vec2 cellUv = fract(gridP) - 0.5;

  float triadIdx = mod(cellId.x + cellId.y * 2.0, 3.0);
  vec3 triadMask = triadIdx < 0.5
    ? vec3(1.00, 0.25, 0.46)
    : (triadIdx < 1.5 ? vec3(0.24, 0.95, 0.43) : vec3(0.36, 0.45, 1.00));

  vec2 wUv = cardUv;
  float warp = 0.24 * sin(wUv.y * 3.3 + uTime * 1.38) + 0.17 * cos(wUv.x * 3.0 - uTime * 1.16);
  float w1 = 0.5 + 0.5 * sin((wUv.x * 4.0 - wUv.y * 2.6) - uTime * 2.38 + warp * 2.9);
  float w2 = 0.5 + 0.5 * cos((wUv.x * 2.5 + wUv.y * 3.5) - uTime * 1.76 - warp * 2.0);
  float diagEnv = smoothstep(-0.08, 0.96, wUv.x * 0.72 + wUv.y * 0.46 + 0.10 * sin(uTime * 0.95));
  float waveEnergy = pow(clamp(w1 * 0.66 + w2 * 0.34, 0.0, 1.0), 1.42) * mix(0.16, 1.12, diagEnv);

  float jitter = 0.91 + 0.09 * sin(uTime * 4.1 + hash21(cellId) * 6.2831);
  waveEnergy *= jitter;

  float sweepFront = clamp((uProgress - 0.38) * 2.15 - (1.0 - (wUv.x * 0.56 + wUv.y * 0.44)) * 0.30, 0.0, 1.0);
  float lockAmt = smoothstep(0.0, 1.0, sweepFront);

  vec2 cellCenterPx = centerPx + mat2(ca, sa, -sa, ca) * ((cellId + 0.5) * pitch);
  vec2 cellCardUv = clamp((cellCenterPx - pad) / innerSize, 0.0, 1.0);
  vec3 cellPhotoRgb = texture(uPhoto, vec2(cellCardUv.x, 1.0 - cellCardUv.y)).rgb;

  float baseRad = mix(0.23, 0.43, clamp(waveEnergy, 0.0, 1.0));
  float targetLuma = dot(cellPhotoRgb, vec3(0.2126, 0.7152, 0.0722));
  float lockedRad = mix(0.28, 0.47, clamp(targetLuma * 1.25, 0.0, 1.0));
  float dotRadius = mix(mix(baseRad, lockedRad, lockAmt), 0.82, coalesce);

  float dist = length(cellUv);
  float dotAlpha = 1.0 - smoothstep(dotRadius - 0.11, dotRadius + 0.06, dist);

  vec3 waveCol = triadMask * (0.06 + 1.18 * waveEnergy);
  vec3 latentDotCol = triadMask * (cellPhotoRgb * 2.05 + 0.05);
  vec3 dotRgb = mix(waveCol, latentDotCol, lockAmt);

  vec3 baseField = mix(vec3(0.070, 0.073, 0.086), cellPhotoRgb * 0.36, lockAmt);
  vec3 halftoneComposite = mix(baseField, dotRgb, dotAlpha);

  vec3 resolved = mix(halftoneComposite, targetRgb, coalesce);
  fragColor = vec4(resolved * cardMask, 1.0);
}
`;

export class NanoBananaGenerationIntro {
  private rootEl: HTMLElement;
  private statusRowEl: HTMLElement;
  private statusTextEl: HTMLElement;
  private canvasEl: HTMLCanvasElement;
  private promptTextEl: HTMLElement;
  private promptTextNode: Text;
  private actionBtnEl: HTMLButtonElement;

  private gl: WebGL2RenderingContext | null = null;
  private prog: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private photoTex: WebGLTexture | null = null;
  private uLocs: {
    res: WebGLUniformLocation | null;
    dpr: WebGLUniformLocation | null;
    time: WebGLUniformLocation | null;
    progress: WebGLUniformLocation | null;
    photo: WebGLUniformLocation | null;
  } | null = null;

  // Cached canvas geometry (never calls getBoundingClientRect inside requestAnimationFrame!)
  private cachedW = 1080;
  private cachedH = 810;
  private cachedDpr = 1.5;
  private glPrepared = false;

  private rafId = 0;
  private hideTimer = 0;
  private running = false;
  private skipPending = false;
  private currentComplete: ((skipped: boolean, cardRect: GenCardImageRect | null) => void) | null = null;
  private currentPhaseCb: ((phase: GenIntroPhase) => void) | null = null;

  constructor() {
    this.rootEl = document.getElementById('nb3-gen-stage')!;
    this.statusRowEl = document.getElementById('nb3-creating-row')!;
    this.statusTextEl = document.getElementById('nb3-creating-text')!;
    this.canvasEl = document.getElementById('nb3-gen-canvas') as HTMLCanvasElement;
    this.promptTextEl = document.getElementById('nb3-gen-prompt')!;
    this.actionBtnEl = document.getElementById('nb3-gen-stop') as HTMLButtonElement;

    // Persistent Text node so per-character updates mutate `.data` without tearing down DOM nodes
    this.promptTextEl.textContent = '';
    this.promptTextNode = document.createTextNode('Describe your image');
    this.promptTextEl.appendChild(this.promptTextNode);

    this.initWebGL();

    this.actionBtnEl.addEventListener('click', (ev) => {
      ev.stopPropagation();
      this.skip();
    });
    window.addEventListener('resize', () => {
      if (!this.rootEl.hidden) this.syncCanvasMetrics();
    });
  }

  public get isActive(): boolean {
    return this.running;
  }

  /** True while pixels are actively animating on the intro overlay (typing or WebGL2 dot-matrix). */
  public get isAnimatingMotion(): boolean {
    if (this.skipPending) return false;
    const st = this.rootEl.dataset.state;
    return this.running && (st === 'input' || st === 'typing' || st === 'creating');
  }

  /** True while the #000000 black stage completely covers the 3D viewport. */
  public get isOpaqueCover(): boolean {
    const st = this.rootEl.dataset.state;
    return (
      !this.rootEl.hidden &&
      (st === 'black' || st === 'input' || st === 'typing' || st === 'submitting' || st === 'creating' || st === 'resolved')
    );
  }

  public get phase(): GenIntroPhase {
    return (this.rootEl.dataset.state as GenIntroPhase) ?? 'hidden';
  }

  /** Computes the exact viewport CSS rectangle of the inner 4:3 generated image inside `#nb3-gen-canvas`. */
  public getGeneratedImageRect(): GenCardImageRect {
    const r = this.canvasEl.getBoundingClientRect();
    return {
      cx: r.left + r.width * 0.5,
      cy: r.top + r.height * 0.5,
      width: Math.max(64, r.width - CARD_PAD_X_CSS * 2),
      height: Math.max(48, r.height - CARD_PAD_Y_CSS * 2),
      radius: CARD_RESOLVED_RADIUS_CSS,
    };
  }

  private setPhase(phase: GenIntroPhase): void {
    if (this.rootEl.dataset.state === phase) return;
    this.rootEl.dataset.state = phase;
    this.currentPhaseCb?.(phase);
  }

  /** Immediately covers the viewport with a pure #000000 black screen during scene pre-warm. */
  public enterBlackScreen(): void {
    this.cancelPending();
    document.body.classList.add('gen-intro-active');
    this.rootEl.hidden = false;
    this.rootEl.dataset.state = 'black';
    this.statusRowEl.dataset.visible = 'false';
    this.statusRowEl.dataset.done = 'false';
    this.statusTextEl.textContent = 'Creating your image with Nano Banana 3';
    this.canvasEl.dataset.visible = 'false';
    this.promptTextNode.data = 'Describe your image';
    this.promptTextEl.dataset.placeholder = 'true';
    this.actionBtnEl.dataset.mode = 'send';
    this.actionBtnEl.dataset.pressing = 'false';
  }

  private initWebGL(): void {
    const gl = this.canvasEl.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      desynchronized: true,
      powerPreference: 'high-performance',
    });
    if (!gl) return;

    const compile = (type: number, src: string): WebGLShader | null => {
      const sh = gl.createShader(type);
      if (!sh) return null;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        console.warn('[NB3 GenShader]', gl.getShaderInfoLog(sh));
        gl.deleteShader(sh);
        return null;
      }
      return sh;
    };

    const vs = compile(gl.VERTEX_SHADER, VERT_SRC);
    const fs = compile(gl.FRAGMENT_SHADER, FRAG_SRC);
    if (!vs || !fs) return;

    const prog = gl.createProgram();
    if (!prog) return;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      console.warn('[NB3 GenShader link]', gl.getProgramInfoLog(prog));
      return;
    }

    this.gl = gl;
    this.prog = prog;
    this.vao = gl.createVertexArray();
    this.photoTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.photoTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    this.uLocs = {
      res: gl.getUniformLocation(prog, 'uRes'),
      dpr: gl.getUniformLocation(prog, 'uDpr'),
      time: gl.getUniformLocation(prog, 'uTime'),
      progress: gl.getUniformLocation(prog, 'uProgress'),
      photo: gl.getUniformLocation(prog, 'uPhoto'),
    };
  }

  private uploadTargetPhoto(img: TexImageSource): void {
    const gl = this.gl;
    if (!gl || !this.photoTex) return;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.photoTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    this.glPrepared = false;
  }

  /** Measures unscaled canvas CSS box ONCE (outside rAF) and allocates the WebGL2 backing buffer. */
  private syncCanvasMetrics(): void {
    // Cap DPR at 1.5x for soft feathered dots -> ~44% fewer Retina pixels, locked 60-120fps!
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const cssW = this.canvasEl.offsetWidth || this.canvasEl.getBoundingClientRect().width || 720;
    const cssH = this.canvasEl.offsetHeight || this.canvasEl.getBoundingClientRect().height || 540;
    const w = Math.max(2, Math.round(cssW * dpr));
    const h = Math.max(2, Math.round(cssH * dpr));
    this.cachedW = w;
    this.cachedH = h;
    this.cachedDpr = dpr;
    if (this.canvasEl.width !== w || this.canvasEl.height !== h) {
      this.canvasEl.width = w;
      this.canvasEl.height = h;
    }
    this.glPrepared = false;
  }

  private renderShaderFrame(tSec: number, progress01: number): void {
    const gl = this.gl;
    if (!gl || !this.prog || !this.uLocs) return;
    if (!this.glPrepared) {
      gl.viewport(0, 0, this.cachedW, this.cachedH);
      gl.useProgram(this.prog);
      gl.bindVertexArray(this.vao);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.photoTex);
      gl.uniform1i(this.uLocs.photo, 0);
      gl.uniform2f(this.uLocs.res, this.cachedW, this.cachedH);
      gl.uniform1f(this.uLocs.dpr, this.cachedDpr);
      this.glPrepared = true;
    }
    gl.uniform1f(this.uLocs.time, tSec);
    gl.uniform1f(this.uLocs.progress, progress01);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  public play(opts: GenIntroRunOptions): void {
    this.enterBlackScreen();

    let sceneReady = !opts.waitFor;
    opts.waitFor?.then(
      () => { sceneReady = true; },
      () => { sceneReady = true; },
    );

    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      this.running = true;
      this.currentComplete = opts.onComplete;
      this.currentPhaseCb = opts.onPhaseChange ?? null;
      this.currentPhaseCb?.('resolved');
      const done = () => {
        if (!this.running) return;
        this.running = false;
        this.currentComplete = null;
        this.currentPhaseCb = null;
        this.rootEl.dataset.state = 'hidden';
        this.rootEl.hidden = true;
        document.body.classList.remove('gen-intro-active');
        opts.onComplete(false, null);
      };
      (opts.waitFor ?? Promise.resolve()).then(done, done);
      return;
    }

    this.running = true;
    this.currentComplete = opts.onComplete;
    this.currentPhaseCb = opts.onPhaseChange ?? null;
    this.syncCanvasMetrics();
    this.uploadTargetPhoto(opts.targetImage);
    this.renderShaderFrame(0, 0);

    // Silky, uniform 60fps typing cadence (~42 chars/sec, zero random frame-jitter!)
    // with only a deliberate, readable breath after commas and periods.
    const charTimes = new Float64Array(opts.prompt.length);
    let tCursor = 0;
    for (let i = 0; i < opts.prompt.length; i++) {
      const ch = opts.prompt[i];
      tCursor += 0.024;
      if (ch === ',' || ch === ';') tCursor += 0.14;
      else if (ch === '.') tCursor += 0.22;
      charTimes[i] = tCursor;
    }
    const typingDur = tCursor;

    const tStart = performance.now();
    const tInputIn = 0.36;
    const tTypeStart = 1.05;
    const tTypeEnd = tTypeStart + typingDur;
    const tPressStart = tTypeEnd + 0.56;
    const tGenStart = tPressStart + 0.24;
    const tGenDone = tGenStart + 3.15;
    const minHold = 0.58;
    const chromeLead = 0.26;
    let tChromeHide = Infinity;

    let enteredCreating = false;
    let enteredResolved = false;
    let lastCharCount = 0;

    const tick = (now: number) => {
      if (!this.running) return;
      const elapsed = (now - tStart) / 1000;

      if (this.skipPending) {
        if (sceneReady) {
          this.finish(true);
          return;
        }
        if (this.rootEl.dataset.state !== 'resolved') {
          this.setPhase('resolved');
          this.canvasEl.dataset.visible = 'true';
          this.statusRowEl.dataset.visible = 'true';
          this.statusRowEl.dataset.done = 'true';
          this.statusTextEl.textContent = 'First view generated · Expanding into 3D scene…';
          this.renderShaderFrame(3.15, 1.0);
        }
        this.rafId = requestAnimationFrame(tick);
        return;
      }

      if (elapsed >= tInputIn && elapsed < tTypeStart) {
        this.setPhase('input');
      } else if (elapsed >= tTypeStart && elapsed < tGenStart) {
        if (elapsed < tTypeEnd) {
          if (this.rootEl.dataset.state !== 'typing') {
            this.setPhase('typing');
            this.promptTextEl.dataset.placeholder = 'false';
          }
          const tType = elapsed - tTypeStart;
          let chars = lastCharCount;
          while (chars < charTimes.length && charTimes[chars] <= tType) chars++;
          const count = Math.max(1, chars);
          if (count !== lastCharCount) {
            lastCharCount = count;
            this.promptTextNode.data = opts.prompt.slice(0, count);
          }
        } else {
          if (this.rootEl.dataset.state !== 'submitting') {
            this.promptTextEl.dataset.placeholder = 'false';
            this.promptTextNode.data = opts.prompt;
            lastCharCount = opts.prompt.length;
            this.setPhase('submitting');
          }
          if (elapsed >= tPressStart && this.actionBtnEl.dataset.pressing !== 'true') {
            this.actionBtnEl.dataset.pressing = 'true';
          }
        }
      } else if (elapsed >= tGenStart && elapsed < tGenDone) {
        if (!enteredCreating) {
          enteredCreating = true;
          this.promptTextEl.dataset.placeholder = 'false';
          this.promptTextNode.data = opts.prompt;
          this.actionBtnEl.dataset.pressing = 'false';
          this.actionBtnEl.dataset.mode = 'stop';
          this.setPhase('creating');
          this.statusRowEl.dataset.visible = 'true';
          this.canvasEl.dataset.visible = 'true';
        }
        const genU = Math.min(1, Math.max(0, (elapsed - tGenStart) / (tGenDone - tGenStart)));
        this.renderShaderFrame(elapsed - tGenStart, genU);
      } else if (elapsed >= tGenDone) {
        if (!enteredResolved) {
          enteredResolved = true;
          this.renderShaderFrame(tGenDone - tGenStart, 1.0);
          this.statusRowEl.dataset.done = 'true';
          this.statusTextEl.textContent = 'First view generated · Expanding into 3D scene…';
          this.setPhase('resolved');
        }
        if (tChromeHide === Infinity && sceneReady && elapsed >= tGenDone + minHold - chromeLead) {
          tChromeHide = elapsed;
          this.statusRowEl.dataset.visible = 'false';
        }
        if (elapsed >= tChromeHide + chromeLead) {
          this.finish(false);
          return;
        }
      }

      this.rafId = requestAnimationFrame(tick);
    };

    this.rafId = requestAnimationFrame(tick);
  }

  public skip(): void {
    if (!this.running) return;
    if (this.rafId === 0) {
      this.finish(true);
      return;
    }
    this.skipPending = true;
    this.currentPhaseCb?.('resolved');
  }

  private cancelPending(): void {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    if (this.hideTimer) {
      window.clearTimeout(this.hideTimer);
      this.hideTimer = 0;
    }
    this.running = false;
    this.skipPending = false;
    this.currentComplete = null;
    this.currentPhaseCb = null;
  }

  private finish(skipped: boolean): void {
    if (!this.running) return;
    this.running = false;
    this.skipPending = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    const cb = this.currentComplete;
    this.currentComplete = null;
    this.currentPhaseCb = null;
    const cardRect = skipped ? null : this.getGeneratedImageRect();

    this.rootEl.dataset.state = 'exiting';
    cb?.(skipped, cardRect);

    this.hideTimer = window.setTimeout(() => {
      this.rootEl.dataset.state = 'hidden';
      this.rootEl.hidden = true;
    }, skipped ? 140 : 200);
  }
}
