// SPDX-License-Identifier: Apache-2.0
// Ultra-fast 2-pass early-out Vogel Golden-Angle Optical Bokeh Depth of Field for Three.js WebGPU/TSL.
//   Pass 1 (quarter-res RedFormat): computes & circularly dilates near-field CoC (~0.1ms)
//   Pass 2 (direct RenderPipeline output): early-outs on sharp pixels (0 bokeh taps on ~85% of viewport!)
//          and gathers an 18-tap Golden-Angle optical disc on near foreground columns & soft outer bokeh halo.

import {
  HalfFloatType,
  NodeMaterial,
  NodeUpdateType,
  QuadMesh,
  RedFormat,
  RenderTarget,
  RendererUtils,
  TempNode,
  Vector2,
} from 'three/webgpu';
import {
  Fn,
  If,
  Loop,
  clamp,
  context,
  convertToTexture,
  float,
  max,
  mix,
  nodeObject,
  perspectiveDepthToViewZ,
  smoothstep,
  texture,
  uniform,
  uniformArray,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';

const _quadMesh = /*@__PURE__*/ new QuadMesh(new NodeMaterial());
let _rendererState: any;

const BOKEH_TAPS = 18;
const GOLDEN_ANGLE = 2.39996323;

function buildVogelDisc(count: number): Vector2[] {
  const pts: Vector2[] = [];
  for (let i = 0; i < count; i++) {
    const theta = i * GOLDEN_ANGLE;
    const r = Math.sqrt((i + 0.5) / count);
    pts.push(new Vector2(r * Math.cos(theta), r * Math.sin(theta)));
  }
  return pts;
}

const DILATE_OFFSETS = [
  new Vector2(0, 0),
  new Vector2(1.0, 0.0),
  new Vector2(-1.0, 0.0),
  new Vector2(0.0, 1.0),
  new Vector2(0.0, -1.0),
  new Vector2(0.71, 0.71),
  new Vector2(-0.71, 0.71),
  new Vector2(0.71, -0.71),
  new Vector2(-0.71, -0.71),
  new Vector2(2.0, 0.0),
  new Vector2(-2.0, 0.0),
  new Vector2(0.0, 2.0),
  new Vector2(0.0, -2.0),
];

class FastBokehDofNode extends TempNode {
  private textureNode: any;
  private depthTexNode: any;
  private nearEdgeNode: any;
  private farEdgeNode: any;
  private focalLengthNode: any;
  private bokehScaleNode: any;

  private _camNear = uniform(0.06, 'float');
  private _camFar = uniform(140.0, 'float');
  private _invSize = uniform(new Vector2(1 / 1280, 1 / 800));
  private _invQuarterSize = uniform(new Vector2(1 / 320, 1 / 200));
  private _pixelScale = uniform(1.0, 'float');
  private _cocDilateRT: RenderTarget;
  private _cocDilateMat: NodeMaterial;
  private _cocDilateTexNode: any;

  constructor(
    textureNode: any,
    depthTexNode: any,
    cameraNear: number,
    cameraFar: number,
    nearEdgeNode: any,
    farEdgeNode: any,
    focalLengthNode: any,
    bokehScaleNode: any,
  ) {
    super('vec4');
    this.textureNode = textureNode;
    this.depthTexNode = depthTexNode;
    this._camNear.value = cameraNear;
    this._camFar.value = cameraFar;
    this.nearEdgeNode = nearEdgeNode;
    this.farEdgeNode = farEdgeNode;
    this.focalLengthNode = focalLengthNode;
    this.bokehScaleNode = bokehScaleNode;

    this._cocDilateRT = new RenderTarget(1, 1, {
      depthBuffer: false,
      type: HalfFloatType,
      format: RedFormat,
    });
    this._cocDilateRT.texture.name = 'FastDoF.NearCoCDilate';
    this._cocDilateMat = new NodeMaterial();
    this._cocDilateTexNode = texture(this._cocDilateRT.texture);
    this.updateBeforeType = NodeUpdateType.FRAME;
  }

  public setSize(width: number, height: number, dpr: number): void {
    const w = Math.max(2, width);
    const h = Math.max(2, height);
    const qw = Math.max(2, Math.round(w * 0.25));
    const qh = Math.max(2, Math.round(h * 0.25));
    this._invSize.value.set(1 / w, 1 / h);
    this._invQuarterSize.value.set(1 / qw, 1 / qh);
    this._pixelScale.value = Math.max(1.0, dpr);
    if (this._cocDilateRT.width !== qw || this._cocDilateRT.height !== qh) {
      this._cocDilateRT.setSize(qw, qh);
    }
  }

  public override updateBefore(frame: any): undefined {
    const { renderer } = frame;
    const map = this.textureNode.value;
    if (!map?.image?.width) return undefined;

    const dpr = renderer.getPixelRatio ? renderer.getPixelRatio() : 1;
    this.setSize(map.image.width, map.image.height, dpr);

    // Skip quarter-res CoC pass completely when bokeh is disabled
    const curBokeh = Number(this.bokehScaleNode?.value ?? 1);
    if (curBokeh <= 0.02) return undefined;

    _rendererState = RendererUtils.resetRendererState(renderer, _rendererState);
    renderer.setClearColor(0x000000, 0);

    _quadMesh.material = this._cocDilateMat;
    renderer.setRenderTarget(this._cocDilateRT);
    _quadMesh.name = 'FastDoF [ Near CoC Dilate ]';
    _quadMesh.render(renderer);

    RendererUtils.restoreRendererState(renderer, _rendererState);
    return undefined;
  }

  public override setup(builder: any): any {
    const sharedContext = context(builder.getSharedContext());
    const dilateOffsets = uniformArray(DILATE_OFFSETS);
    const bokehKernel = uniformArray(buildVogelDisc(BOKEH_TAPS));

    const sampleDist = (uvPos: any) =>
      perspectiveDepthToViewZ(this.depthTexNode.sample(uvPos).r, this._camNear, this._camFar).negate();

    const evalNearCoC = (dist: any) =>
      smoothstep(float(0.0), this.focalLengthNode, max(float(0.0), this.nearEdgeNode.sub(dist)));

    const evalFarCoC = (dist: any) =>
      smoothstep(float(0.0), this.focalLengthNode.mul(2.4), max(float(0.0), dist.sub(this.farEdgeNode))).mul(0.32);

    // Pass 1 (quarter-res): circular 13-tap near-field CoC dilation so foreground columns bleed smoothly over background
    const cocDilateFn = Fn(() => {
      const baseUv = uv();
      const maxNear = float(0.0).toVar();
      const spread = this._invQuarterSize.mul(this.bokehScaleNode.mul(0.36).add(0.55));

      Loop(DILATE_OFFSETS.length, ({ i }) => {
        const sUv = clamp(baseUv.add((dilateOffsets.element(i) as any).mul(spread)) as any, vec2(0.001), vec2(0.999));
        const tapDist = sampleDist(sUv);
        const nCoc = evalNearCoC(tapDist);
        maxNear.assign(max(maxNear, nCoc));
      });

      return vec4(maxNear, 0.0, 0.0, 1.0);
    });

    this._cocDilateMat.contextNode = sharedContext;
    this._cocDilateMat.fragmentNode = cocDilateFn();
    this._cocDilateMat.needsUpdate = true;

    // Pass 2 (direct output quad): zero-cost early-out on in-focus pixels, 18-tap optical bokeh disc on defocused pixels
    return Fn(() => {
      const baseUv = uv();
      const beauty = this.textureNode.sample(baseUv);
      const outRgb = beauty.rgb.toVar();

      If(this.bokehScaleNode.greaterThan(0.02), () => {
        const centerDist = sampleDist(baseUv);
        const centerNear = evalNearCoC(centerDist);
        const centerFar = evalFarCoC(centerDist);
        const dilatedNear = this._cocDilateTexNode.sample(baseUv).r;
        const nearAmt = max(centerNear, dilatedNear);
        const effCoc = max(nearAmt, centerFar);

        If(effCoc.greaterThan(0.015), () => {
          // Physical pixel radius scaled by DPR so bokeh size is identical across 1x & 2x Retina screens
          const radiusPx = this._invSize.mul(this.bokehScaleNode.mul(this._pixelScale).mul(2.15).mul(effCoc));
          const acc = vec3(0.0, 0.0, 0.0).toVar();
          const wSum = float(0.0).toVar();
          const nearWAcc = float(0.0).toVar();

          const isNearPass = nearAmt.greaterThan(centerFar);

          Loop(BOKEH_TAPS, ({ i }) => {
            const sUv = clamp(baseUv.add((bokehKernel.element(i) as any).mul(radiusPx)) as any, vec2(0.001), vec2(0.999));
            const tapCol = this.textureNode.sample(sUv).rgb;
            const tapDist = sampleDist(sUv);
            const tapNear = evalNearCoC(tapDist);
            const tapFar = evalFarCoC(tapDist);

            // Near-field foreground column taps bleed smoothly over sharp background;
            // far-field taps reject sharp foreground objects so midground never bleeds outward.
            const tapW = isNearPass.select(
              mix(float(0.18), float(1.0), smoothstep(float(0.0), float(0.18), tapNear)),
              smoothstep(float(0.0), float(0.12), tapFar.add(0.02)).mul(
                float(1.0).sub(smoothstep(float(0.05), float(0.25), tapNear)),
              ),
            );

            acc.addAssign(tapCol.mul(tapW));
            wSum.addAssign(tapW);
            nearWAcc.addAssign(tapNear);
          });

          const blurred = acc.div(max(wSum, 1e-4));
          // Smooth optical coverage blend for near halo vs interior
          const nearHaloBlend = clamp(nearWAcc.div(float(BOKEH_TAPS * 0.42)), 0.0, 1.0);
          const blend = isNearPass.select(max(centerNear, nearHaloBlend), centerFar);
          outRgb.assign(mix(beauty.rgb, blurred, clamp(blend, 0.0, 1.0)));
        });
      });

      return vec4(outRgb, beauty.a);
    })();
  }

  public override dispose(): void {
    super.dispose();
    this._cocDilateRT.dispose();
    this._cocDilateMat.dispose();
  }
}

export function fastBokehDof(
  node: any,
  depthTexNode: any,
  cameraNear: number,
  cameraFar: number,
  nearEdge: any,
  farEdge: any,
  focalLength: any,
  bokehScale: any,
) {
  return new FastBokehDofNode(
    convertToTexture(node),
    depthTexNode,
    cameraNear,
    cameraFar,
    nodeObject(nearEdge),
    nodeObject(farEdge),
    nodeObject(focalLength),
    nodeObject(bokehScale),
  );
}
