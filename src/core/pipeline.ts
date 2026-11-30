/* Modified from Patch Trompe by the Potemkin contributors; see NOTICE and PROVENANCE.md. */
import * as THREE from 'three';
import { detailOf, GEOMETRY_MODEL, MODELS, priceOf, prompts, type EditModel, type PromptContext, type PromptSetting } from '../providers/models';
import { runGeometry } from '../providers/fal';
import { hasFalAccess, isLocalRoute, mergeProviderOptions, routeEdit, type LocalBackend, type ProviderFallback, type ProviderKind, type ProviderOptions, type ResolvedProvider } from '../providers/router';
import { loadSegmenter } from '../providers/sam';
import {
  buildCleanupCandidates,
  buildPartOrientBuckets,
  cleanAutoregressiveReprojectionState,
  computeHeroToneStats,
  findUnpaintedGrazingTargets,
  scoreCleanupCandidate,
  shouldUseSingleImageLock,
  stabilizeAutoregressiveTone,
  stabilizeAutoregressiveToneByPart,
  updateHeroToneBank,
  type HeroToneBank,
  type HeroToneStats,
} from './avm';
import { colorCorrect, dilate, editMask, featherComposite, fraction, keepOnly, maskImage, masksFromState, paintedFromState, untouched,
  type ViewMasks } from './composite';
import { projectionDepthConfig, type ProjectionDepthConfig } from './atlas';
import { heroTurnaroundPrompt, packGrid2x2, splitGrid2x2 } from './hero-sheet';
import { preAlignGeneratedView, type PreAlignOptions } from './pre-align';
import {
  evaluateViewDecisionGate,
  updatePartAppearanceBank,
  type DecisionGateOptions,
  type PartAppearanceBank,
  type VlmJudgeFn,
} from './decision-gate';
import type { Engine } from './engine';
import { checkView, GRID, viewFaces, type Planes, type Segment, type ViewFaces } from './fidelity';
import { bitmapToRGBA, resizeRGBA, toDataUrl } from './image';
import { paintability } from './paintability';
import { stage, stageAsync } from './profile';
import { defectMap, fullDetail } from './defects';
import { conditionStateWithWear } from './finish';
import { DEFAULT_PLAN, FLOOR_BAND, cellDensity, holeLookViews, holeTargets, holeViews, lookViews, pixelsPerMetre, plan as makePlan, samplePlayerPoints, surfaceOf, type Plan, type PlanOptions } from './planner';
import { nameParts } from './naming';
import { classifyView, describeView } from './semantics';
import { cellWeights } from './surface-weights';
import { swatchSheet, wantsSwatches } from './swatches';
import { makeCamera, viewDirection, ViewRenderer, type ViewSpec } from './views';

export interface PipelineOptions {
  /** The look, as materials only: anything named here (a fountain, a stall) gets painted onto walls. */
  style: string;
  /** Roof material for the roof passes. */
  roofStyle: string;
  /** What the ground is made of, for the floor pass: the ground only, as it looks from straight above. */
  floorStyle: string;
  /**
   * How many earlier views of the same place a gap-filling view is sent as reference pictures, with a model that takes
   * several images (core/references.ts). One to three help; more pull the picture away from the view. 0: none.
   */
  references: number;
  /** The model for hole and clean-up views, when it is not the fill model (a faster one, for small touch-ups). */
  holeModel?: string;
  /**
   * Hole and clean-up views carry notes that name their biggest gaps (core/notes.ts `gapNotes`), with a model that
   * reads notes: the gap is outlined on the render and labelled with its part's name.
   */
  gapNotes: boolean;
  /** Things to add at spots in the level, drawn as notes onto the renders of the views that see them (core/notes.ts). */
  notes?: Note[];
  /** Hole and clean-up views continue the surfaces around a gap and add no windows or doors of their own. */
  plainFills: boolean;
  /** Paint surface colour only, with no shading (a diffuse pass), as a base for normal, roughness and occlusion maps. */
  diffuse: boolean;
  /** How the picture is described to a caption-style model: unset (a photorealistic photo), 'photo', 'aaa' or 'scout' (see PromptContext). */
  wording?: 'photo' | 'aaa' | 'scout' | 'retro' | 'remaster' | 'survey' | 'cel' | 'transfer' | 'production';
  /** How the place is worded when the standard wording (walls with windows and shutters, plaster, market stalls) does not fit it. */
  setting?: PromptSetting;
  /**
   * Photos of the real place the level is built after, as URLs: every view is sent them beside its render, as many
   * as its model takes (EditModel.maxStyle), for what the surfaces are like: material, colour, carving, wear. They
   * take the place of the sample sheet (`styleReference`). Close shots of surfaces serve best; a wide shot of the
   * place is the kind of picture a model hands back in place of the view.
   */
  styleImages?: string[];
  /**
   * How many of them a view is sent, when not as many as its model takes by default (EditModel.maxStyle: three or
   * four, set where the references are photos of surfaces). A look that is a film's and not a material's is carried
   * by more pictures: its machines, its rooms, its decks. MiniMax H3 takes up to 16 images, FLUX 3 Klein ten.
   */
  styleMax?: number;
  firstModel: string;
  fillModel: string;
  /** Views with more than this share of unpainted geometry use the first-view model. */
  mostlyNew: number;
  feather: number;
  seed: number;
  plan: Partial<PlanOptions>;
  /**
   * Check every painted view against the blockout (core/fidelity.ts) and hold back faces the model painted over:
   * what it replaced with something else never goes onto the level, what it merged into a neighbour waits for the
   * view's second go.
   */
  check: boolean;
  /** A face was painted over when no mask the segmentation model offers for it overlaps it by this much (IoU). */
  checkThreshold: number;
  /**
   * Second goes per view: when a view has faces held back, the same camera paints again once the planned views
   * are done, only what is still unpainted, with a prompt that says the shapes are parts of their own (one more
   * fill-model call). 0: merged faces are accepted at once, and only replaced ones are held back.
   */
  checkRetries: number;
  /** A second go is worth a call when more than this share of the frame was held back. */
  retryAbove: number;
  /**
   * A hole view or a second go is only paid for when it can turn at least this share of its frame into texture
   * (unpainted level seen at a usable angle). By the time such a view comes up, others have often painted its part.
   */
  minFresh: number;
  /**
   * Also test big flat faces with a geometry model (one MoGe-2 call per view that has one): a face that is flat in
   * the level must be flat in the painting. Catches a scene painted as one object across a wall, which the masks
   * alone let through.
   */
  checkPlanes: boolean;
  /** With the plane test: also hold back, cell by cell, patches of a flat face painted as some other surface. */
  checkCells: boolean;
  /**
   * Show mostly-unpainted views a sheet of material samples from the texture so far, so they match its paving and
   * plaster instead of inventing their own (core/swatches.ts). Off by default: measured on five cameras it brought
   * colours only a little closer, and a view with too little in it can come back as the sheet itself.
   */
  styleReference: boolean;
  /**
   * For a level that came without part names: have a vision model name its shapes before painting, so the prompts
   * can say what each gray shape is (core/naming.ts). Does nothing when the file names its parts or they are
   * already named.
   */
  nameParts: boolean;
  /** Primary inference route per job: 'fal' (cloud default), 'openrouter' (native OpenRouter API), 'local' ($0 local endpoint), or 'auto'. */
  provider?: ProviderKind;
  /** Fallback route when the primary provider fails or is unreachable ('none' by default so local runs stay offline/free). */
  providerFallback?: ProviderFallback;
  /** Local backend protocol: 'auto' probes ComfyUI (:8188), diffusers (:8000) and Hunyuan3D-Paint (:8081). */
  localBackend?: LocalBackend;
  /** Base URL of the local inference endpoint (e.g. 'http://127.0.0.1:8188'). */
  localUrl?: string;
  /** Optional local checkpoint / model identifier override. */
  localModel?: string;
  /** Optional custom ComfyUI API workflow JSON template. */
  localWorkflow?: Record<string, unknown>;
  /** Route diminishing-return tail views (`plan.budget.localModelTailViews`) to local while keeping hero views on cloud. */
  localTail?: boolean;
  /** Optional explicit OpenRouter image model slug override (e.g. 'bytedance-seed/seedream-5-5'). */
  openrouterModel?: string;
  /** Optional explicit OpenRouter vision-language model slug for part naming. */
  openrouterVisionModel?: string;
  /** Optional OpenRouter API base URL override. */
  openrouterUrl?: string;
  /** Optional bring-your-own OpenRouter API key (blank uses server-side `/api/openrouter/*` proxy). */
  openrouterKey?: string;
  /**
   * Condition unpainted clay creases/ridges with subtle signed-curvature cavity grime and arris wear cues and ground
   * prompts accordingly (`src/core/finish.ts`); automatically bypassed when `diffuse` (pure albedo) is enabled.
   */
  wearConditioning?: boolean;
  /**
   * Enforce strict single-image pixel lock (`image_urls.length === 1`) on follow-up views that already contain 3D
   * reprojected paint from earlier views (`core/avm.ts`). Preserves FLUX 3 Klein's 0.98–0.99 IoU alignment while
   * propagating brick scale and tone through the partially-painted 3D render. Defaults to `true` when
   * `plan.autoregressive` is enabled.
   */
  singleImageLock?: boolean;
  /**
   * Max extra views for the AVM pose-ranked co-visibility cleanup pass targeting the largest remaining unpainted or
   * grazing-angle surfaces (e.g. under stair landings, recessed reveals). Skips automatically when already clean.
   */
  covisCleanup?: number;
  /**
   * Enable the 4-layer Per-View Decision Gate (`core/decision-gate.ts`) before `engine.paint()`: checks 3D silhouette
   * edge recall, cross-part material bleed against `PartAppearanceBank`, depth-silhouette edge guarding, oblique
   * ceiling suppression, and optional VLM Judge (`vlmJudge`). Defaults to `true` when `plan.autoregressive` is on.
   */
  decisionGate?: boolean;
  /** Guard radius (px at 1024) stripped along 3D depth-silhouette edges when `decisionGate` is active (default `4`). */
  silhouetteGuardPx?: number;
  /** Adaptive RGB-disagreement far-side silhouette bleed band (px at 1024, default `8`; `0` disables). */
  silhouetteBleedBandPx?: number;
  /** Minimum viewing cosine for projecting onto downward-facing ceilings/soffits (`ny < -0.6`, default `0.38`). */
  ceilingMinCos?: number;
  /** Optional VLM pairwise `[3D Clay/State | Generated]` decision judge callback. */
  vlmJudge?: VlmJudgeFn;
  /**
   * Enable per-view local edge-guided pre-alignment (`core/pre-align.ts`) before compositing & atlas projection,
   * snapping subtle 2–6 px generator micro-shifts onto exact 3D silhouettes (bolts, flange grooves, ribs, trim).
   * Defaults to `true` in `--mode object`, `false` for architectural levels unless opted in.
   */
  preAlign?: boolean | PreAlignOptions;
}

export const DEFAULT_PIPELINE: PipelineOptions = {
  style: 'a Mediterranean hill village: weathered limestone and ochre plaster walls, wooden doors and shutters, worn cobblestone paving',
  roofStyle: 'old terracotta clay roof tiles: curved Mediterranean tiles in neat rows running down the slope, weathered and slightly uneven, with patches of lichen',
  floorStyle: 'worn cobblestone paving: rounded stones in warm beige and gray, tightly set',
  plainFills: true, diffuse: false, references: 2, gapNotes: false,
  firstModel: 'flux3-klein', fillModel: 'flux3-klein', mostlyNew: 0.75, feather: 10, seed: 7, plan: {},
  check: true, checkCells: false, checkThreshold: 0.5, checkRetries: 1, retryAbove: 0.01, minFresh: 0.01, checkPlanes: true, styleReference: false, nameParts: true,
  wearConditioning: true,
};

import { NOTE_OPEN, drawNotes, gapNotes, notesInView, pinNotes, type Note, type NoteInView, type PinnedNote } from './notes';
import { focusOf, pickReferences } from './references';

export interface ViewRecord {
  index: number;
  wave: number;
  spec: ViewSpec;
  model: string;
  /** Which inference backend actually painted this view ('fal', 'openrouter', or 'local'). */
  provider?: ResolvedProvider;
  first: boolean;
  unknownFraction: number;
  /** The prompt text sent with this view. */
  prompt?: string;
  /** Share of the area to paint that the model handed back unpainted (left out of the projection). */
  left?: number;
  /** Share of the area to paint in faces the model painted over and that were held back; unset when the view wasn't checked. */
  ignored?: number;
  /** Share of the area to paint in faces the model merged into a neighbour, held back or accepted. */
  merged?: number;
  /** The notes this view was sent and asked to carry out (core/notes.ts), by their words. */
  notes?: string[];
  /** The earlier views this one was sent as reference pictures of the place (core/references.ts), by index. */
  references?: number[];
  /** The view was shown the sheet of material samples (core/swatches.ts). */
  swatches?: boolean;
  /** How many photos of the real place the view was sent (PipelineOptions.styleImages). */
  site?: number;
  seconds: number;
  price: number;
  /** Under 1 when the model painted smaller than the view and its image was scaled up: the share of real detail along a side. */
  detail?: number;
  /** top-down RGBA at view size */
  clay: Uint8ClampedArray;
  state: Uint8ClampedArray;
  edit: Uint8Array;
  gen: Uint8ClampedArray;
  comp: Uint8ClampedArray;
  coverage: number;   // painted share of the texture after this view
  predicted: number;  // planner's share of reachable surface captured after this view
}

export interface RunRecord {
  level: string;
  /** Names of the level's shapes as this run used them, when the file itself named nothing. */
  parts?: string[];
  options: PipelineOptions;
  plan: Plan;
  views: ViewRecord[];
  /** What the image models cost (the PBR maps, when made, are counted in `pbr`). */
  cost: number;
  seconds: number;
  /** The finishing fill was applied (core/finish.ts): what no view painted carries its part's colours. */
  finished?: boolean;
  /** Parts textured on their own (core/partpass.ts), in the order they were applied; `file` is the textured GLB in the run's folder. */
  partPass?: { name: string; file: string; price: number; exact: boolean; /** Made to match a still of the part in the painted room. */ still?: boolean }[];
  /** The ground laid from tiles (core/ground.ts); `files` are the tiles in the run's folder. */
  ground?: { files: string[]; size: number; style: string; span: number; cell: number; turn: number; dirt: number; seed: number; only?: string[]; price: number;
    /** With `only`: every face of those parts, not just the ones facing up. */
    any?: boolean;
    /** 'mirror': the tile repeated and mirrored at its edges (a material with a grain); default: random patches. */
    lay?: 'patches' | 'mirror';
    /** False: the tiles keep their own tone; they are not brought to the tone the views gave the surface (a new material). */
    match?: boolean };
  /** Notes carried out on the ground after it was laid (Session.groundNotes); `file` is the picture in the run's folder. */
  groundNotes?: { text: string; spec: ViewSpec; file: string; price: number }[];
  /** Texture-space multi-view seam consolidation applied after view projection (core/consolidate.ts). */
  consolidated?: { size: number; flow?: boolean; lambda?: number; before: import('./consolidate').SeamScore; after: import('./consolidate').SeamScore };
  /** Paint3D-style UV-space inpainting + intrinsic delighting & importance-gated sharpening (core/uv-refine.ts). */
  uvRefined?: { size: number; delight?: number; sharpen?: number; importanceGate?: number; unpaintedBefore: number; unpaintedAfter: number;
    bakedShadingBefore: import('./uv-refine').BakedShadingScore; bakedShadingAfter: import('./uv-refine').BakedShadingScore };
  /** AVM pose-ranked co-visibility cleanup summary (core/avm.ts). */
  covisCleanup?: CovisCleanupSummary;
  /** Normal and roughness maps made for this run's texture (core/pbr.ts). */
  pbr?: import('./pbr').PbrMetadata;
}

export interface CovisCleanupSummary {
  viewsAdded: number;
  paintedBefore: number;
  paintedAfter: number;
  grazingBefore: number;
  grazingAfter: number;
  meanPoseCoVisibility: number;
  cost: number;
  candidatesEvaluated: number;
  cameras?: { position: [number, number, number]; target: [number, number, number]; fov: number; deficitShare: number; poseCoVisibility: number }[];
}

export type PipelineEvent =
  | { type: 'planned'; plan: Plan; options: PipelineOptions }
  /** News from the blockout check: the model loading, or why views are painted without it. */
  | { type: 'check'; message: string }
  /** News from naming the level's shapes; `names` once they are in. */
  | { type: 'parts'; message: string; names?: string[] }
  | { type: 'view-start'; index: number; wave: number; model: string; state: Uint8ClampedArray }
  | { type: 'view-done'; view: ViewRecord; cost: number; elapsed: number }
  | { type: 'error'; index: number; message: string }
  | { type: 'done'; record: RunRecord };

async function withRetry<T>(fn: (attempt: number) => Promise<T>, tries = 2): Promise<T> {
  let last: unknown;
  for (let a = 0; a < tries; a++) {
    try {
      return await fn(a);
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

/** One view rendered against the current texture, with what to ask the model for. */
export interface PreparedView {
  spec: ViewSpec;
  clay: Uint8ClampedArray;
  state: Uint8ClampedArray;
  /** What the model is sent when that is not `state` as it is: the state with this view's notes drawn on it. */
  sent?: Uint8ClampedArray;
  /** The notes this view carries out. */
  notes?: NoteInView[];
  /** Where the view's unpainted surface is (its mean position), to find earlier views that look at it. */
  focus?: [number, number, number];
  /** The earlier views sent with it as reference pictures, by index. */
  refs?: number[];
  /** Masks the model's answer is composited with (roof passes leave unpainted non-roof pixels out of them). */
  masks: ViewMasks;
  /** 1 wherever the view shows the level, whatever the pass. */
  geometry: Uint8Array;
  /** The level's faces in this view, for the blockout check. */
  faces: ViewFaces;
  /** Per pixel, the cosine between the surface normal and the direction to the camera (0 off the level). */
  cos: Float32Array;
  /** Per pixel camera distance (m) for silhouette-guarded autoregressive reprojection cleaning. */
  depth?: Float32Array;
  /** Per pixel world normal + part label (`a - 1`) for decision-gate silhouette & bleed verification. */
  nrm?: Float32Array;
  /** Per pixel encoded `(partId << 2) | orientation` bucket for part-aware autoregressive tone stabilization. */
  partBuckets?: Uint16Array;
  /** Scene part names for decision-gate diagnostics & VLM judge prompts. */
  labels?: string[];
  /** Share of the frame this view can turn into texture: level not painted yet, seen at a usable angle. */
  fresh: number;
  edit: Uint8Array;
  /** Only these pixels are projected (roof and hole passes); everything when undefined. */
  keep?: Uint8Array;
  unknownFraction: number;
  isFirst: boolean;
  skip: boolean;
  model: EditModel;
  prompt: PromptContext;
}

/**
 * @param cap for a clean-up view: the capture quality at which the texture holds all the detail it can
 *   (core/defects.ts `fullDetail`); texels captured that well are left alone
 * @param roofsByPass the run has roof passes: other views leave unpainted roofs alone (from the street the models
 *   see them at a graze and paint them as walls or sky, and a roof pass rarely sees them enough better to replace it)
 */
export function prepareView(engine: Engine, spec: ViewSpec, o: PipelineOptions, startOfRun: boolean,
  roofsByPass = false, cap?: number): PreparedView {
  return stage('view.prepare', () => prepareViewNow(engine, spec, o, startOfRun, roofsByPass, cap));
}

function prepareViewNow(engine: Engine, spec: ViewSpec, o: PipelineOptions, startOfRun: boolean,
  roofsByPass = false, cap?: number): PreparedView {
  const first = MODELS[o.firstModel], fill = MODELS[o.fillModel], hole = MODELS[o.holeModel ?? o.fillModel];
  if (!first || !fill || !hole) throw new Error(`unknown model ${!first ? o.firstModel : !fill ? o.fillModel : o.holeModel}`);
  const S = engine.size;
  // hole views keep everything painted, however poor, so the model sees it as it is
  const { state, mask, clay } = stage('view.render', () => engine.renderView(spec, spec.kind === 'fill' ? 0 : undefined, spec.kind === 'clean' ? cap : undefined));
  const { pos, nrm } = stage('view.readGeometry', () => engine.readGeometry());
  const labels = engine.level.labels;
  // the ground roofs are judged against: the play area's floor when the level says where players are (a loft's
  // neighbours reach far below it), else the lowest point of the level
  const cls = stage('prep.classify', () => classifyView(nrm, pos, labels, (engine.level.playArea ?? engine.level.bounds).min.y, !engine.level.shapes));
  let masks = masksFromState(mask);
  const geometry = masks.geometry;
  const roofPass = spec.kind === 'roof';
  const fillPass = spec.kind === 'fill';
  const floorPass = spec.kind === 'floor';
  const cleanPass = spec.kind === 'clean';
  // the ground under a floor view: facing up, at the floor's height (not the tops of steps, crates or wells)
  const ground = floorPass ? cls.floor.map((_, i) => (nrm[4 * i + 3] > 0.5 && nrm[4 * i + 1] > 0.7 && Math.abs(pos[4 * i + 1] - (spec.floor ?? 0)) < FLOOR_BAND ? 1 : 0)) : undefined;
  let keep: Uint8Array | undefined;
  if (roofPass) {
    // Paint roofs only. Unpainted walls and ground in view are left out entirely (not targets, not references).
    keep = cls.roof;
    masks = { geometry: masks.geometry.map((g, i) => g & (masks.known[i] | cls.roof[i])), known: masks.known };
  } else if (fillPass) {
    // Paint only what nothing has painted yet; everything else in view is reference, however poor.
    const painted = paintedFromState(mask);
    masks = { geometry: masks.geometry, known: masks.geometry.map((g, i) => g & painted[i]) };
    keep = dilate(masks.geometry.map((g, i) => g & (1 - painted[i])), S, S, 2);
  } else if (ground) {
    // Paint the ground only. From above, walls are slivers flaring out to the frame's edges: not targets, not references.
    keep = ground;
    masks = { geometry: masks.geometry.map((g, i) => g & (masks.known[i] | ground[i])), known: masks.known };
  } else if (cleanPass) {
    // Paint only what this camera would capture clearly better than the texture has it (or has nothing for);
    // everything else in view is reference and stays as it is.
    keep = dilate(masks.geometry.map((g, i) => g & (1 - masks.known[i])), S, S, 2);
  } else if (roofsByPass) {
    // Roofs wait for their own passes: unpainted roofs are neither targets nor references here.
    masks = { geometry: masks.geometry.map((g, i) => g & (masks.known[i] | (1 - cls.roof[i]))), known: masks.known };
    keep = geometry.map((g, i) => g & (1 - cls.roof[i]));
  }
  const unknown = masks.geometry.map((g, i) => (g && !masks.known[i] ? 1 : 0));
  const unknownAll = fraction(unknown, roofPass ? cls.roof : ground ?? masks.geometry);   // over what this pass may paint
  // After a floor pass the ground in a player's view is already painted. Which model paints the view goes by how
  // much of the rest is unpainted: a view of bare walls over a painted floor is still a blank view.
  let unknownFraction = unknownAll;
  if (!roofPass && !fillPass && !floorPass && (o.plan.floors ?? 0) > 0) {
    unknownFraction = fraction(unknown, masks.geometry.map((g, i) => g & (1 - (cls.floor[i] & masks.known[i]))));
  }
  const isFirst = !roofPass && !fillPass && !floorPass && !cleanPass && (startOfRun || unknownAll > 0.97);
  // How much of the frame this view can turn into texture: unpainted level seen at a usable angle.
  const cos = new Float32Array(S * S);
  let freshPx = 0;
  for (let i = 0; i < S * S; i++) {
    if (!geometry[i]) continue;
    const dx = spec.position[0] - pos[4 * i], dy = spec.position[1] - pos[4 * i + 1], dz = spec.position[2] - pos[4 * i + 2];
    cos[i] = Math.abs(nrm[4 * i] * dx + nrm[4 * i + 1] * dy + nrm[4 * i + 2] * dz) / (Math.hypot(dx, dy, dz) || 1);
    if (unknown[i] && cos[i] >= 0.3) freshPx++;
  }
  const fresh = freshPx / (S * S);
  // No model call when nearly everything in view is already good, or (hole views and second goes, which paint only
  // what is unpainted) when what is left wouldn't fill `minFresh` of the frame.
  const skip = fillPass || cleanPass ? fresh < o.minFresh : !isFirst && unknownFraction < 0.03;
  const model = fillPass || cleanPass ? hole : roofPass ? fill : floorPass || isFirst || unknownFraction > o.mostlyNew ? first : fill;
  const edit = stage('prep.editMask', () => editMask(masks, S, S, Math.round(3 * S / 1024)));
  // one shape that holds over 40% of the level's surface is a shell: a whole room or building, floor included
  const shapes = engine.level.shapes;
  const shells = shapes?.map((p) => p.area > 0.4 * engine.level.surfaceArea);
  const desc = stage('prep.describe', () => describeView(cls, labels, S, isFirst ? undefined : edit, shells));
  const prompt: PromptContext = { look: o.style, roofLook: o.roofStyle, parts: desc.parts,
    mode: roofPass ? 'roof' : floorPass ? 'floor' : isFirst ? 'first' : 'fill', floor: engine.level.mode !== 'object' && desc.floorShare > 0.5,
    overcast: !!engine.clay.lighting.overcast, indirect: !!engine.clay.lighting.indirect,
    ...(engine.level.mode === 'object' ? { object: true } : {}),
    ...(engine.clay.guideMode === 'semantic-ao' ? { guide: 'semantic-ao' as const } : {}) };
  if (floorPass) {
    let known = 0, all = 0;
    for (let i = 0; i < S * S; i++) { all += geometry[i]; known += geometry[i] & masks.known[i]; }
    prompt.floorLook = o.floorStyle;
    prompt.context = all > 0 && known / all > 0.05;
    prompt.span = 2 * (spec.position[1] - (spec.floor ?? 0)) * Math.tan(THREE.MathUtils.degToRad(spec.fov) / 2);
  }
  // Notes pinned to the level: this view carries out those it sees well and that nothing has painted yet; around
  // those it sees badly it paints nothing, so the spot is still bare when a view that sees it well comes.
  let sent: Uint8ClampedArray | undefined;
  const carried: NoteInView[] = [];
  if (o.notes?.length && model.readsNotes && !roofPass && !floorPass) {
    const open = notesInView(pinned(engine, o.notes), makeCamera(spec), pos, nrm, masks.known, S).filter((n) => n.open >= NOTE_OPEN);
    let reserve: Uint8Array | undefined;
    for (const n of open) {
      if (n.well) { carried.push(n); continue; }
      reserve ??= new Uint8Array(S * S);
      for (let i = 0; i < reserve.length; i++) reserve[i] |= n.footprint[i];
    }
    if (reserve) {
      const around = dilate(reserve, S, S, Math.round(6 * S / 1024));
      keep = (keep ?? geometry).map((g, i) => g & (1 - around[i]));
    }
  }
  // A view that fills gaps is told what its biggest gaps are, by notes on the render.
  if (o.gapNotes && model.readsNotes && (fillPass || cleanPass)) {
    const big = scenery(engine);
    carried.push(...gapNotes(cls.label, unknown, labels, S, 3, 0.004, undefined, 0.3, (l) => big[l]));
  }
  let conditionedState = state;
  if ((o.wearConditioning ?? true) && !o.diffuse && !roofPass && !floorPass && engine.clay.guideMode !== 'semantic-ao') {
    const wear = stage('prep.wear', () => conditionStateWithWear(state, unknown, pos, nrm, S));
    conditionedState = wear.state;
    if (wear.cavityShare >= 0.04 || wear.ridgeShare >= 0.03) {
      prompt.wear = {
        ...(wear.cavityShare >= 0.04 ? { cavity: true } : {}),
        ...(wear.ridgeShare >= 0.03 ? { ridge: true } : {}),
      };
    }
  }
  if (carried.length) {
    prompt.notes = carried.map((n) => n.note.text).join('; ');
    sent = drawNotes(conditionedState, S, carried);
  }
  if (spec.again) prompt.shapes = true;
  if (o.diffuse) prompt.diffuse = true;
  if (o.wording) prompt.wording = o.wording;
  if (o.setting) prompt.setting = o.setting;
  if ((fillPass || cleanPass) && o.plainFills && !carried.length) prompt.plain = true;   // a note asks for more than bare wall
  const depth = new Float32Array(S * S);
  for (let i = 0; i < S * S; i++) depth[i] = pos[4 * i + 3];
  const partBuckets = stage('prep.buckets', () => buildPartOrientBuckets(nrm, S * S));
  const focus = stage('prep.focus', () => focusOf(pos, unknown, cos));
  const faces = stage('prep.faces', () => viewFaces(pos, nrm, S));
  return { spec, clay, state: conditionedState, ...(sent ? { sent, notes: carried } : {}), focus, masks, geometry, faces, cos, depth, nrm, partBuckets, labels, fresh, edit, keep, unknownFraction, isFirst, skip, model, prompt };
}

/** Which parts are scenery: over 2% of the level's surface each (walls, floor, ceiling), as the part pass counts them. */
const sceneryBy = new WeakMap<Engine, boolean[]>();
function scenery(engine: Engine): boolean[] {
  let have = sceneryBy.get(engine);
  if (have) return have;
  const g = engine.level.geometry, pos = g.getAttribute('position'), lab = g.getAttribute('label'), index = g.index;
  const area = new Float64Array(engine.level.labels.length);
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const tris = (index ? index.count : pos.count) / 3;
  for (let t = 0; t < tris; t++) {
    const v = (k: number) => (index ? index.getX(3 * t + k) : 3 * t + k);
    a.fromBufferAttribute(pos, v(0)); b.fromBufferAttribute(pos, v(1)); c.fromBufferAttribute(pos, v(2));
    area[Math.round(lab.getX(v(0)))] += b.sub(a).cross(c.sub(a)).length() / 2;
  }
  have = [...area].map((x) => x > 0.02 * engine.level.surfaceArea);
  sceneryBy.set(engine, have);
  return have;
}

/** A run's notes snapped onto its level, worked out once. */
const pinnedBy = new WeakMap<Engine, { notes: Note[]; pinned: PinnedNote[] }>();
function pinned(engine: Engine, notes: Note[]): PinnedNote[] {
  const have = pinnedBy.get(engine);
  if (have?.notes === notes) return have.pinned;
  const made = pinNotes(notes, engine.level.geometry, engine.level.bvh);
  pinnedBy.set(engine, { notes, pinned: made });
  return made;
}

/**
 * The photos of the real place (PipelineOptions.styleImages), fetched once and brought down to a size worth
 * sending: a megapixel says all a model takes from a reference.
 */
export async function loadStyleImages(urls: string[] | undefined, signal?: AbortSignal): Promise<string[]> {
  const out: string[] = [];
  for (const url of urls ?? []) {
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error(`reference image ${url}: ${res.status}`);
    const bmp = await createImageBitmap(await res.blob());
    const k = Math.min(1, 1024 / Math.max(bmp.width, bmp.height));
    const w = Math.round(bmp.width * k), h = Math.round(bmp.height * k);
    out.push(toDataUrl(bitmapToRGBA(bmp, w, h), w, h, 'image/jpeg', 0.9));
  }
  return out;
}

/**
 * The photos of the real place one view is sent: as many as its model takes, none for roof and floor passes (their
 * prompts are about one material seen from above). Notes them on the view's prompt, which must say what they are.
 */
export function siteFor(p: Pick<PreparedView, 'model' | 'prompt' | 'spec'>, images: string[], max?: number): string[] {
  const sent = p.spec.kind === 'roof' || p.spec.kind === 'floor' ? [] : images.slice(0, p.model.maxStyle ? max ?? p.model.maxStyle : 0);
  p.prompt.site = sent.length || undefined;
  return sent;
}

/** What a view costs: its model's price at this size, and what the photos sent beside the render add. */
export const viewPrice = (p: Pick<PreparedView, 'model' | 'prompt'>, size: number) =>
  priceOf(p.model, size) + (p.prompt.site ?? 0) * (p.model.imagePrice ?? 0);

export const promptText = (p: Pick<PreparedView, 'model' | 'prompt'>) =>
  p.model.text?.(p.prompt) ?? (p.model.key === 'flux3-klein' ? prompts.caption(p.prompt) : prompts.instruction(p.prompt));

/** What the blockout check needs: something that segments, how strict to be, and (optionally) the plane test. */
export interface Check { segment: Segment; threshold: number; planes?: Planes; onPlanes?: () => void; cells?: boolean }

/** The plane test's geometry model for one camera: MoGe-2 on fal, its maps brought down to the check's grid. */
/** The plane test sends the geometry model at most this many pixels a side (it is charged per megapixel). */
const PLANE_SIZE = 1024;
const planePrice = (viewSize: number) => (GEOMETRY_MODEL.price * Math.min(viewSize, PLANE_SIZE) ** 2) / 1e6;

export function falPlanes(fov: number, signal?: AbortSignal): Planes {
  return async (image, size) => {
    // flatness and facing are read on a 256 grid, so a megapixel is plenty whatever the view's size
    const s = Math.min(size, PLANE_SIZE);
    const r = await runGeometry(toDataUrl(resizeRGBA(image, size, size, s), s, s, 'image/jpeg', 0.92), fov, signal);
    const normals = bitmapToRGBA(r.normals, GRID, GRID);
    const mask = bitmapToRGBA(r.valid, GRID, GRID);
    const valid = new Uint8Array(GRID * GRID);
    for (let c = 0; c < valid.length; c++) valid[c] = mask[4 * c] > 127 ? 1 : 0;
    return { normals, valid };
  };
}

/**
 * Remove any global warm/cool white-balance cast on discrete `--mode object` views by comparing empty neutral grey
 * studio background pixels (`!geometry[i]`) of `gen` against `state`. Preserves luminance/exposure while locking
 * Wave 0 turnaround sheets and Wave 1+ detail passes to the exact same neutral studio white balance.
 */
function neutralizeStudioWhiteBalance(
  gen: Uint8ClampedArray,
  state: Uint8ClampedArray,
  geometry: Uint8Array,
): Uint8ClampedArray {
  let sR = 0, sG = 0, sB = 0, gR = 0, gG = 0, gB = 0, n = 0;
  const stride = geometry.length > 65536 ? 7 : 1;
  for (let i = 0; i < geometry.length; i += stride) {
    if (geometry[i]) continue;
    const o = 4 * i;
    sR += state[o]; sG += state[o + 1]; sB += state[o + 2];
    gR += gen[o]; gG += gen[o + 1]; gB += gen[o + 2];
    n++;
  }
  if (n < 64) return gen;
  sR /= n; sG /= n; sB /= n;
  gR /= n; gG /= n; gB /= n;
  // Only activate when the rendered studio background is genuinely neutral grey (not blue sky).
  if (Math.max(Math.abs(sR - sG), Math.abs(sG - sB), Math.abs(sR - sB)) > 4 || sG < 70 || gR < 30 || gG < 30 || gB < 30) {
    return gen;
  }
  const rR = sR / gR, rG = sG / gG, rB = sB / gB;
  const meanR = (rR + rG + rB) / 3;
  // Normalize out exposure so we ONLY correct white-balance hue tint (skip if already neutral within 0.5%).
  const kR = THREE.MathUtils.clamp(rR / meanR, 0.90, 1.10);
  const kG = THREE.MathUtils.clamp(rG / meanR, 0.90, 1.10);
  const kB = THREE.MathUtils.clamp(rB / meanR, 0.90, 1.10);
  if (Math.max(Math.abs(kR - 1), Math.abs(kG - 1), Math.abs(kB - 1)) < 0.005) return gen;
  const out = new Uint8ClampedArray(gen.length);
  for (let i = 0; i < gen.length; i += 4) {
    out[i] = Math.min(255, Math.round(gen[i] * kR));
    out[i + 1] = Math.min(255, Math.round(gen[i + 1] * kG));
    out[i + 2] = Math.min(255, Math.round(gen[i + 2] * kB));
    out[i + 3] = gen[i + 3];
  }
  return out;
}

/**
 * Composite empty studio background pixels (`!geometry[i]`) back onto `state`'s exact flat neutral studio grey after
 * alignment and decision-gating. Keeps multi-view `refUrls` and saved view previews free of invented floor gradients,
 * cast ground shadows, or inter-view backdrop brightness jumps without ever touching projected geometry pixels.
 */
function maskStudioBackdrop(
  gen: Uint8ClampedArray,
  state: Uint8ClampedArray,
  geometry: Uint8Array,
): Uint8ClampedArray {
  let sR = 0, sG = 0, sB = 0, n = 0;
  const stride = geometry.length > 65536 ? 13 : 1;
  for (let i = 0; i < geometry.length; i += stride) {
    if (geometry[i]) continue;
    const o = 4 * i;
    sR += state[o]; sG += state[o + 1]; sB += state[o + 2];
    n++;
  }
  if (n < 32) return gen;
  sR /= n; sG /= n; sB /= n;
  if (Math.max(Math.abs(sR - sG), Math.abs(sG - sB), Math.abs(sR - sB)) > 4 || sG < 70) return gen;
  const out = new Uint8ClampedArray(gen);
  for (let i = 0; i < geometry.length; i++) {
    if (geometry[i]) continue;
    const o = 4 * i;
    out[o] = state[o];
    out[o + 1] = state[o + 1];
    out[o + 2] = state[o + 2];
    out[o + 3] = 255;
  }
  return out;
}

/**
 * Ask the model for one prepared view and composite its answer next to the known texture. With `check`, faces of
 * the level the model replaced with something else are left out of `comp`; `strict` also leaves out the faces it
 * merged into a neighbour, for a view that will have a second go at them (see core/fidelity.ts).
 */
export async function generateView(p: PreparedView, size: number, seed: number, feather: number, signal?: AbortSignal, check?: Check,
  swatchUrl?: string, refUrls?: string[], styleUrls?: string[], providerOpts?: ProviderOptions,
  avmOpts?: { cleanReprojection?: boolean; heroTone?: HeroToneStats; heroBank?: HeroToneBank; decisionGate?: DecisionGateOptions; partBank?: PartAppearanceBank; depthCfg?: ProjectionDepthConfig; preAlign?: PreAlignOptions }) {
  // In autoregressive single-image lock mode, prune isolated 1-px speckles, shallow grazing fringes, and depth-silhouette
  // bleed pixels on the sent render while keeping `p.state` exact for `featherComposite`.
  let sentImg = p.sent ?? p.state;
  let activeMasks = p.masks;
  if (avmOpts?.cleanReprojection && !p.sent && !p.isFirst) {
    const cleaned = cleanAutoregressiveReprojectionState(
      p.state, p.clay, p.masks.known, p.masks.geometry, p.cos, size, size,
      {
        depth: p.depth,
        nrm: p.nrm,
        ...(avmOpts.depthCfg ? { depthJump: avmOpts.depthCfg.avmDepthJump, minDepthStep: avmOpts.depthCfg.avmMinDepthStep } : {}),
      },
    );
    sentImg = cleaned.sentState;
    if (cleaned.prunedPixels > 0) {
      activeMasks = { geometry: p.masks.geometry, known: cleaned.cleanedKnown };
    }
  }
  // Only attach a binary mask when it actually contains both edited and preserved regions (>= 0.2% each),
  // as required by masked precise-edit APIs such as Ideogram 4.6 (`mask_url`).
  let maskUrl: string | undefined;
  if (p.model.mask) {
    let ones = 0;
    for (let i = 0; i < p.edit.length; i++) ones += p.edit[i];
    const minPx = Math.max(16, Math.round(p.edit.length * 0.002));
    if (ones >= minPx && p.edit.length - ones >= minPx) {
      maskUrl = toDataUrl(maskImage(p.edit, p.model.mask === 'black'), size, size);
    }
  }
  const imageUrl = stage('view.encodeRequest', () => toDataUrl(sentImg, size, size, 'image/jpeg', 0.95));
  const r = await stageAsync('view.provider', () => routeEdit(p.model, {
    imageUrl, swatchUrl, refUrls, ...(styleUrls?.length ? { styleUrls } : {}),
    maskUrl,
    prompt: p.prompt, seed, size,
  }, signal, providerOpts));
  const decoded = stage('view.decode', () => bitmapToRGBA(r.image, size, size));
  const rawGen = p.prompt.object
    ? neutralizeStudioWhiteBalance(decoded, p.state, activeMasks.geometry)
    : decoded;
  let gen = rawGen;
  let preAlignSummary: { meanShiftPx: number; maxShiftPx: number; edgeCorrBefore: number; edgeCorrAfter: number; activeCells: number; applied: boolean } | undefined;
  if (avmOpts?.preAlign && p.spec.kind !== 'floor' && p.spec.kind !== 'roof') {
    const pa = preAlignGeneratedView({
      gen: rawGen,
      clay: p.clay,
      geometry: activeMasks.geometry,
      known: p.isFirst ? undefined : activeMasks.known,
      depth: p.depth,
      nrm: p.nrm,
      size,
      opts: {
        ...(avmOpts.depthCfg ? { depthJump: avmOpts.depthCfg.gateDepthJump, minDepthStep: avmOpts.depthCfg.gateMinDepthStep } : {}),
        ...avmOpts.preAlign,
      },
    });
    if (pa.applied) gen = pa.rgba;
    preAlignSummary = {
      meanShiftPx: pa.meanShiftPx,
      maxShiftPx: pa.maxShiftPx,
      edgeCorrBefore: pa.edgeCorrBefore,
      edgeCorrAfter: pa.edgeCorrAfter,
      activeCells: pa.activeCells,
      applied: pa.applied,
    };
  }
  const k = size / 1024;   // pixel radii below are tuned at 1024 px views
  const corrected = stage('view.colorCorrect', () => colorCorrect(p.state, gen, activeMasks, size, size, { band: 6 * k, blur: Math.round(8 * k), falloff: 120 * k }));
  // Whatever the model left as gray clay stays unpainted, so a later view (or the hole pass) gets another go at it.
  const unknown = activeMasks.geometry.map((g, i) => (g && !activeMasks.known[i] ? 1 : 0));
  // Guard against multi-hop autoregressive exposure/tint drift relative to hero anchor `v0` (part- & orientation-aware when available)
  let stabilized = corrected;
  let driftLuma: number | undefined;
  if (!p.isFirst && p.spec.kind !== 'roof' && p.spec.kind !== 'floor') {
    if (avmOpts?.heroBank && p.partBuckets) {
      const stab = stabilizeAutoregressiveToneByPart(corrected, unknown, p.partBuckets, avmOpts.heroBank);
      stabilized = stab.rgba;
      driftLuma = stab.driftLuma;
    } else if (avmOpts?.heroTone) {
      const stab = stabilizeAutoregressiveTone(corrected, unknown, avmOpts.heroTone);
      stabilized = stab.rgba;
      driftLuma = stab.driftLuma;
    }
  }
  const comp = stage('view.feather', () => featherComposite(p.state, stabilized, activeMasks, size, size, feather * k));
  const leftOver = stage('view.untouched', () => untouched(p.state, gen, unknown, size, size));
  let nLeft = 0, nUnknown = 0;
  for (let i = 0; i < unknown.length; i++) { nLeft += leftOver[i]; nUnknown += unknown[i]; }
  // Layer 1 + Layer 2 Per-View Decision Gate: prune cross-part material bleed, vanished 3D silhouettes, depth-edge
  // halos, and shallow oblique ceiling projections *before* pixels ever enter the 3D atlas.
  let gateDrop: Uint8Array | undefined;
  let gateSummary: { decision: 'accept' | 'mask_parts' | 'retry'; badParts: string[]; droppedShare: number; silhouetteRecall: number; reason: string } | undefined;
  if (avmOpts?.decisionGate && p.depth && p.nrm && nUnknown && p.spec.kind !== 'floor') {
    const gRes = await evaluateViewDecisionGate({
      clay: p.clay,
      state: p.state,
      gen,
      depth: p.depth,
      nrm: p.nrm,
      cos: p.cos,
      geometry: p.geometry,
      unknown,
      labels: p.labels ?? [],
      size,
      partBank: avmOpts.partBank,
      opts: avmOpts.decisionGate,
    });
    gateDrop = gRes.dropMask;
    gateSummary = {
      decision: gRes.decision,
      badParts: gRes.badParts,
      droppedShare: gRes.droppedShare,
      silhouetteRecall: gRes.silhouetteRecall,
      reason: gRes.reason,
    };
  }

  // Faces of the level the model painted over (a prop turned into paving, a wall into an alley) stay unpainted too.
  const withheld = (extra?: Uint8Array) => {
    let drop: Uint8Array | undefined = nLeft ? leftOver : undefined;
    if (gateDrop) drop = drop ? drop.map((v, i) => v | gateDrop![i]) : gateDrop;
    if (extra) drop = drop ? drop.map((v, i) => v | extra[i]) : extra;
    const keep = drop ? (p.keep ?? p.geometry).map((v, i) => v & (1 - drop[i])) : p.keep;
    return keep ? keepOnly(comp, keep, p.geometry) : comp;
  };
  const cleanGen = p.prompt.object ? maskStudioBackdrop(gen, p.state, activeMasks.geometry) : gen;
  const out = { gen: cleanGen, seconds: r.seconds, expanded: r.expanded, left: nUnknown ? nLeft / nUnknown : 0, providerUsed: r.providerUsed, ...(r.cost !== undefined ? { cost: r.cost } : {}), ...(driftLuma !== undefined ? { driftLuma } : {}), ...(gateSummary ? { gate: gateSummary } : {}), ...(preAlignSummary ? { preAlign: preAlignSummary } : {}) };
  if (check && nUnknown) {
    try {
      const planes: Planes | undefined = check.planes && (async (image, s) => { check.onPlanes?.(); return check.planes!(image, s); });
      const c = await checkView(check.segment, gen, size, p.faces, unknown, check.threshold, planes, { yaw: p.spec.yaw, pitch: p.spec.pitch, cells: !!check.cells });
      return { ...out, comp: withheld(c.replaced > 0 ? c.drop : undefined), ignored: c.replaced, merged: c.merged, heldOfFrame: c.heldOfFrame,
        strict: c.merged > 0 ? { comp: withheld(c.dropMerged), ignored: c.replaced + c.merged } : undefined };
    } catch (e) {
      console.warn(`blockout check failed on view ${p.spec.id}: ${(e as Error).message}`);   // paint it unchecked
    }
  }
  return { ...out, comp: withheld(), ignored: undefined, merged: undefined, heldOfFrame: 0, strict: undefined };
}

/**
 * The most a planned run can cost, and roughly how long it takes. Which model paints a view is only known once the
 * views before it are painted (mostly-unpainted views go to the first-view model), so every view after the first
 * is counted at the dearer of the two; roof and hole views always use the fill model. About 10 s a wave. With the
 * blockout check, every view but the roof views may come back for `secondGoes` more fill-model calls: `again` is
 * that part of the cost, counted as if every one of them did, and `planes` what the plane test adds at most.
 */
export function quote(plan: Pick<Plan, 'views' | 'waves'>, o: { firstModel: string; fillModel: string; holes?: number; secondGoes?: number;
  planes?: boolean; viewSize?: number; provider?: ProviderKind; providerFallback?: ProviderFallback }) {
  const size = o.viewSize ?? 1024;
  const eff = mergeProviderOptions({ provider: o.provider, providerFallback: o.providerFallback });
  const price = (key: string) => {
    const m = MODELS[key];
    if (!m || isLocalRoute(eff, m)) return 0;
    return priceOf(m, size);
  };
  const first = price(o.firstModel), fill = price(o.fillModel);
  const holes = o.holes ?? 0;
  let baseCost = holes * fill;
  plan.views.forEach((v, i) => { baseCost += i === 0 || v.kind === 'floor' ? first : v.kind === 'roof' || v.kind === 'fill' ? fill : Math.max(first, fill); });
  const goes = (o.secondGoes ?? 0) * plan.views.filter((v) => v.kind !== 'roof' && v.kind !== 'floor').length;
  const again = goes * fill;
  const paint = baseCost + again;
  // Hosted MoGe-2 plane checks only run when fal access is available.
  const planes = o.planes && hasFalAccess(eff) ? (plan.views.length + holes + goes) * planePrice(size) : 0;
  return { views: plan.views.length + holes, cost: paint + planes, paint, again, planes,
    seconds: 10 * (plan.waves.length + holes + goes), provider: eff.provider ?? 'fal' };
}

/** A run being extended (top-up): its views stay as they are and new views continue its numbering. */
export interface Continuation { views: ViewRecord[]; cost: number; seconds: number; plan: Plan }

export async function runPipeline(engine: Engine, opts: Partial<PipelineOptions>, onEvent: (e: PipelineEvent) => void,
  signal?: AbortSignal, existingPlan?: Plan, cont?: Continuation): Promise<RunRecord> {
  const o: PipelineOptions = { ...DEFAULT_PIPELINE, ...opts, plan: { ...DEFAULT_PIPELINE.plan, ...opts.plan } };
  const t0 = performance.now();
  const plan = existingPlan ?? makePlan(engine.gpu, engine.level, engine.views, o.plan, undefined,
    surfaceOf(engine.atlas, o.plan.grid ?? DEFAULT_PLAN.grid));
  onEvent({ type: 'planned', plan, options: o });
  const jobProvider = mergeProviderOptions({
    provider: o.provider,
    providerFallback: o.providerFallback,
    localBackend: o.localBackend,
    localUrl: o.localUrl,
    localModel: o.localModel,
    localWorkflow: o.localWorkflow,
    localTail: o.localTail,
    openrouterModel: o.openrouterModel,
    openrouterVisionModel: o.openrouterVisionModel,
    openrouterUrl: o.openrouterUrl,
    openrouterKey: o.openrouterKey,
  });
  const strictLocal = jobProvider.provider === 'local' && jobProvider.providerFallback !== 'fal' && jobProvider.providerFallback !== 'openrouter';
  const S = engine.size;
  const views: ViewRecord[] = [];
  let cost = 0;
  // A level that names nothing gets its shapes named first: the prompts then say what each gray shape is.
  // In strict local mode on ComfyUI / Hunyuan3D / procedural image backends, skip cloud part naming so $0 runs stay fast and offline.
  const localHasVlm = jobProvider.localBackend === 'diffusers' && !!jobProvider.localUrl;
  const level = engine.level;
  if (o.nameParts && (!strictLocal || localHasVlm) && level.shapes && level.labels.every((l) => !l) && !signal?.aborted) {
    try {
      onEvent({ type: 'parts', message: `naming the level's ${level.shapes.length} shapes` });
      const named = await nameParts(engine, o.style, {}, undefined, signal, jobProvider);
      cost += named.cost;
      const list = [...new Set(named.names.filter(Boolean))];
      onEvent({ type: 'parts', names: named.names, message: `named ${named.names.filter(Boolean).length} shapes ($${named.cost.toFixed(2)}): ${list.join(', ')}` });
    } catch (e) {
      onEvent({ type: 'parts', message: `painting without part names: ${(e as Error)?.message ?? e}` });
    }
  }
  // The blockout check runs in the page. Where its model can't be fetched or run, views are painted without it.
  let check: Check | undefined;
  if (o.check && !signal?.aborted) {
    try {
      const seg = await loadSegmenter((message) => onEvent({ type: 'check', message }));
      check = { segment: seg.segment, threshold: o.checkThreshold };
      onEvent({ type: 'check', message: `checking each view against the blockout (${seg.device})` });
    } catch (e) {
      onEvent({ type: 'check', message: `painting without the blockout check: ${(e as Error)?.message ?? e}` });
    }
  }
  // Second goes left per planned view. Roof views get none: a second go paints whatever is unpainted in view, and
  // from a roof camera that is walls at a graze.
  const goesLeft: number[] = plan.views.map((v) => (check && v.kind !== 'roof' && v.kind !== 'floor' ? o.checkRetries : 0));
  // the plane test asks the geometry model once per view that has a big flat face; fal lists it per megapixel
  const planeCall = () => { cost += planePrice(S); };
  // Photos of the real place, when the run has them: sent with every view, in place of the sample sheet.
  let siteImages: string[] = [];
  if (o.styleImages?.length && !signal?.aborted) {
    try {
      siteImages = await loadStyleImages(o.styleImages, signal);
      onEvent({ type: 'check', message: `painting from ${siteImages.length} photo${siteImages.length === 1 ? '' : 's'} of the real place` });
    } catch (e) {
      onEvent({ type: 'check', message: `painting without reference photos: ${(e as Error)?.message ?? e}` });
    }
  }
  // The sample sheet is fixed once the texture has four materials to show, so every later view matches the same ones.
  let sheet: string | null = null;
  const reference = (p: PreparedView): string | undefined => {
    if (p.prompt.site) return undefined;
    // only views painted whole by a model that takes a second image (those are the mostly-unpainted ones), once
    // something is painted, and with enough in them
    if (!o.styleReference || p.model.mask || p.spec.kind === 'roof' || p.spec.kind === 'floor' || (views.length === 0 && !cont)) return undefined;
    if (!wantsSwatches(p.faces.faces.map((f) => f.cells / (GRID * GRID)))) return undefined;
    sheet ??= swatchSheet(engine.atlas);
    if (sheet) p.prompt.swatches = true;
    return sheet ?? undefined;
  };
  // Small copies of the views painted so far, to send as reference pictures of a place to views that fill gaps there.
  const painted: { index: number; spec: ViewSpec; url: string }[] = [];
  const remember = (index: number, spec: ViewSpec, gen: Uint8ClampedArray) => {
    const n = Math.min(1024, S);
    stage('view.remember', () => painted.push({ index, spec, url: toDataUrl(resizeRGBA(gen, S, S, n), n, n, 'image/jpeg', 0.85) }));
  };
  const tailStart = jobProvider.localTail && plan.budget?.localModelTailViews
    ? Math.max(1, plan.views.length - plan.budget.localModelTailViews)
    : Infinity;
  const usePlanes = o.checkPlanes && hasFalAccess(jobProvider);
  const depthCfg = projectionDepthConfig(engine.level);
  const useSingleImageLock = o.singleImageLock ?? !!o.plan.autoregressive;
  const useDecisionGate = o.decisionGate ?? !!o.plan.autoregressive;
  const preAlignOpts: PreAlignOptions | undefined = o.preAlign === false
    ? undefined
    : o.preAlign === true
      ? {}
      : typeof o.preAlign === 'object'
        ? o.preAlign
        : engine.level.mode === 'object'
          ? {}
          : undefined;
  const gateOpts: DecisionGateOptions | undefined = useDecisionGate
    ? {
        silhouetteGuardPx: o.silhouetteGuardPx ?? 4,
        ...(o.silhouetteBleedBandPx !== undefined ? { silhouetteBleedBandPx: o.silhouetteBleedBandPx } : {}),
        ceilingMinCos: o.ceilingMinCos ?? 0.38,
        depthJump: depthCfg.gateDepthJump,
        minDepthStep: depthCfg.gateMinDepthStep,
        ...(o.vlmJudge ? { vlmJudge: o.vlmJudge } : {}),
      }
    : undefined;
  // Hero anchor exposure/tint bank + per-part photometric signature bank (for cross-part bleed detection)
  let heroTone: HeroToneStats | undefined;
  let heroBank: HeroToneBank | undefined;
  let partBank: PartAppearanceBank | undefined;
  const firstCont = cont?.views.find((v) => v.gen?.length && v.spec.kind !== 'roof' && v.spec.kind !== 'floor');
  if (firstCont) {
    const gMask = new Uint8Array(S * S);
    for (let i = 0; i < gMask.length; i++) gMask[i] = firstCont.comp[4 * i + 3] > 0 ? 1 : 0;
    heroTone = computeHeroToneStats(firstCont.gen, gMask);
  }
  const generate = (p: PreparedView, index: number, vi?: number, forceSingleLock?: boolean) => {
    const locked = shouldUseSingleImageLock({
      singleImageLock: forceSingleLock ?? useSingleImageLock,
      isFirst: p.isFirst,
      knownShare: 1 - p.unknownFraction,
    });
    const site = locked ? [] : siteFor(p, siteImages, o.styleMax);
    const swatches = locked ? undefined : reference(p);
    const refs = !locked && p.prompt.mode === 'fill' && p.focus && p.model.maxRefs && o.references > 0
      ? pickReferences(p.focus, painted, Math.min(o.references, p.model.maxRefs), engine.level.bvh) : [];
    if (locked) {
      p.prompt.site = undefined;
      p.prompt.swatches = undefined;
    }
    p.prompt.references = refs.length || undefined;
    p.refs = refs.map((r) => r.index);
    const callProvider: ProviderOptions = vi !== undefined && vi >= tailStart
      ? { ...jobProvider, provider: 'local', providerFallback: jobProvider.providerFallback === 'none' ? (jobProvider.provider === 'openrouter' ? 'openrouter' : 'fal') : jobProvider.providerFallback }
      : jobProvider;
    const avmOpts = (locked || gateOpts || preAlignOpts)
      ? {
          depthCfg,
          ...(locked ? { cleanReprojection: true, heroTone, heroBank } : {}),
          ...(gateOpts ? { decisionGate: gateOpts, partBank } : {}),
          ...(preAlignOpts ? { preAlign: preAlignOpts } : {}),
        }
      : undefined;
    // A floor view isn't checked against the blockout: the ground is one face of one material, and the check's
    // segmenter picks out single stones. Only ground pixels of it are projected.
    return withRetry((attempt) => generateView(p, S, o.seed + 1000 * attempt + index, o.feather, signal,
      p.spec.kind !== 'floor' && check ? { ...check, planes: usePlanes ? falPlanes(p.spec.fov, signal) : undefined, onPlanes: planeCall, cells: o.checkCells } : undefined,
      swatches, refs.map((r) => r.url), site, callProvider, avmOpts));
  };
  /**
   * What of a checked view goes onto the level. If enough of it was held back and the view has a second go left,
   * the same camera is queued again after everything planned, and the faces the model merged into a neighbour wait
   * for that. Otherwise they are accepted now.
   */
  const settle = (vi: number, r: Awaited<ReturnType<typeof generateView>>) => {
    if (!goesLeft[vi] || r.heldOfFrame <= o.retryAbove) return { comp: r.comp, ignored: r.ignored };
    const n = plan.views.length;
    plan.views.push({ ...plan.views[vi], id: n, kind: 'fill', again: true });
    plan.waves.push([n]);
    plan.viewCells.push({ cells: new Int32Array(0), q: new Float32Array(0) });
    plan.predicted.push(plan.predicted[plan.predicted.length - 1] ?? 0);
    goesLeft.push(goesLeft[vi] - 1);
    return r.strict ?? { comp: r.comp, ignored: r.ignored };
  };
  const roofsByPass = (o.plan.roofs ?? 0) > 0 || !!cont?.views.some((v) => v.spec.kind === 'roof');
  const indexBase = cont ? Math.max(-1, ...cont.views.map((v) => v.index)) + 1 : 0;
  const waveBase = cont ? Math.max(-1, ...cont.views.map((v) => v.wave)) + 1 : 0;
  for (let w = 0; w < plan.waves.length; w++) {
    if (signal?.aborted) break;
    const isHeroSheetWave = w === 0 && !cont && Boolean(plan.heroSheet) && plan.waves[0].length === 4;
    const prepared = plan.waves[w].map((vi) => {
      const p = { vi, ...prepareView(engine, { ...plan.views[vi], id: indexBase + vi }, o, (vi === 0 || isHeroSheetWave) && !cont, roofsByPass) };
      if (!p.skip) onEvent({ type: 'view-start', index: indexBase + vi, wave: waveBase + w, model: p.model.key, state: p.state });
      return p;
    });
    const todo = prepared.filter((p) => !p.skip);

    // Synchronized 2×2 Hero Turnaround Wave 0 (#4): paint all four 3/4 corner views in ONE single model call,
    // split cleanly, pre-align & decision-gate each corner against its own 3D G-buffer, and project together!
    if (isHeroSheetWave && todo.length === 4) {
      const p0 = todo[0];
      const gridRgba = packGrid2x2(
        [todo[0].sent ?? todo[0].state, todo[1].sent ?? todo[1].state, todo[2].sent ?? todo[2].state, todo[3].sent ?? todo[3].state],
        S, S,
      );
      const allPartNames = [...new Set(todo.flatMap((p) => (p.prompt.parts ? p.prompt.parts.split(/,\s*/) : [])))].join(', ');
      const sheetPromptCtx: PromptContext = { ...p0.prompt, mode: 'first', parts: allPartNames };
      const sheetPromptText = heroTurnaroundPrompt(sheetPromptCtx);
      const sheetModel: EditModel = {
        ...p0.model,
        text: () => sheetPromptText,
        input: (inp) => ({ ...p0.model.input(inp), prompt: sheetPromptText }),
      };
      const sheetSite = siteFor({ model: p0.model, prompt: sheetPromptCtx, spec: p0.spec }, siteImages, o.styleMax);
      const sheetRes = await withRetry((attempt) => routeEdit(
        sheetModel,
        {
          imageUrl: toDataUrl(gridRgba, S, S, 'image/jpeg', 0.95),
          ...(sheetSite.length ? { styleUrls: sheetSite } : {}),
          prompt: sheetPromptCtx,
          seed: o.seed + 1000 * attempt,
          size: S,
        },
        signal,
        jobProvider,
      ));
      const rawGrid = bitmapToRGBA(sheetRes.image, S, S);
      const panels = splitGrid2x2(rawGrid, S, S, 2);
      const kScale = S / 1024;
      const sheetCost = sheetRes.providerUsed === 'local' ? 0 : (sheetRes.cost ?? viewPrice({ model: p0.model, prompt: sheetPromptCtx }, S));
      cost += sheetCost;
      onEvent({ type: 'check', message: `hero 2x2 turnaround sheet painted in ${sheetRes.seconds.toFixed(1)}s (1 call for 4 views, $${sheetCost.toFixed(3)})` });

      for (let pi = 0; pi < 4; pi++) {
        const p = todo[pi];
        let panelGen = p.prompt.object
          ? neutralizeStudioWhiteBalance(panels[pi], p.state, p.masks.geometry)
          : panels[pi];
        if (preAlignOpts) {
          const pa = preAlignGeneratedView({
            gen: panelGen,
            clay: p.clay,
            geometry: p.masks.geometry,
            depth: p.depth,
            nrm: p.nrm,
            size: S,
            opts: { depthJump: depthCfg.gateDepthJump, minDepthStep: depthCfg.gateMinDepthStep, ...preAlignOpts },
          });
          if (pa.applied) {
            panelGen = pa.rgba;
            onEvent({ type: 'check', message: `pre-align hero panel ${pi}: edge NCC ${pa.edgeCorrBefore.toFixed(3)} -> ${pa.edgeCorrAfter.toFixed(3)} (mean ${pa.meanShiftPx}px, max ${pa.maxShiftPx}px)` });
          }
        }
        const corrected = colorCorrect(p.state, panelGen, p.masks, S, S, { band: 6 * kScale, blur: Math.round(8 * kScale), falloff: 120 * kScale });
        const unknown = p.masks.geometry.map((g, idx) => (g && !p.masks.known[idx] ? 1 : 0));
        const comp0 = featherComposite(p.state, corrected, p.masks, S, S, o.feather * kScale);
        const leftOver = untouched(p.state, panelGen, unknown, S, S);
        let nLeft = 0, nUnknown = 0;
        for (let i = 0; i < unknown.length; i++) { nLeft += leftOver[i]; nUnknown += unknown[i]; }
        let drop: Uint8Array | undefined = nLeft ? leftOver : undefined;
        if (gateOpts && p.depth && p.nrm && nUnknown) {
          const gRes = await evaluateViewDecisionGate({
            clay: p.clay, state: p.state, gen: panelGen, depth: p.depth, nrm: p.nrm, cos: p.cos,
            geometry: p.geometry, unknown, labels: p.labels ?? [], size: S, partBank, opts: gateOpts,
          });
          drop = drop ? drop.map((v, idx) => v | gRes.dropMask[idx]) : gRes.dropMask;
          if (gRes.decision !== 'accept') {
            onEvent({ type: 'check', message: `decision gate hero panel ${pi}: ${gRes.reason} (${(100 * gRes.droppedShare).toFixed(0)}% guarded)` });
          }
        }
        const keep = drop ? (p.keep ?? p.geometry).map((v, idx) => v & (1 - drop![idx])) : p.keep;
        const comp = keep ? keepOnly(comp0, keep, p.geometry) : comp0;

        if (!heroTone) heroTone = computeHeroToneStats(panelGen, p.geometry);
        if (p.partBuckets) heroBank = updateHeroToneBank(heroBank, panelGen, p.geometry, p.partBuckets);
        if (p.nrm) {
          const valid = new Uint8Array(S * S);
          for (let i = 0; i < valid.length; i++) valid[i] = comp[4 * i + 3] > 0 ? 1 : 0;
          partBank = updatePartAppearanceBank(partBank, panelGen, p.nrm, valid, S, S);
        }
        // Give Wave 0 panels 0.80× linear density so Wave 1 views keep Wave 0's painted surfaces visible as
        // pixel-locked reference (preventing wholesale clay resets), while close-up detail probes (>=1.6× closer)
        // still cleanly upgrade high-detail surfaces at full native resolution.
        const panelDetail = detailOf(p.model, S) * 0.80;
        engine.paint(p.spec, comp, panelDetail);
        const cleanPanelGen = p.prompt.object ? maskStudioBackdrop(panelGen, p.state, p.masks.geometry) : panelGen;
        const view: ViewRecord = {
          index: indexBase + p.vi, wave: waveBase + w, spec: p.spec, model: p.model.key, provider: sheetRes.providerUsed,
          first: true, unknownFraction: p.unknownFraction, prompt: sheetPromptText, left: nUnknown ? nLeft / nUnknown : 0,
          swatches: false, seconds: sheetRes.seconds / 4, price: sheetCost / 4, detail: panelDetail,
          clay: p.clay, state: p.sent ?? p.state, edit: p.edit, gen: cleanPanelGen, comp,
          coverage: engine.atlas.coverage(), predicted: plan.predicted[p.vi],
        };
        views.push(view);
        remember(view.index, p.spec, cleanPanelGen);
        onEvent({ type: 'view-done', view, cost, elapsed: (performance.now() - t0) / 1000 });
      }
      continue;
    }

    const results = await Promise.all(todo.map((p) => generate(p, indexBase + p.vi, p.vi)
      .then((r) => ({ ok: true as const, r }), (e) => ({ ok: false as const, e }))));
    for (let k = 0; k < todo.length; k++) {
      const p = todo[k];
      const res = results[k];
      if (!res.ok) {
        onEvent({ type: 'error', index: indexBase + p.vi, message: String((res.e as Error)?.message ?? res.e) });
        continue;
      }
      const kept = settle(p.vi, res.r);
      if (res.r.preAlign?.applied) {
        onEvent({ type: 'check', message: `pre-align view ${indexBase + p.vi}: edge NCC ${res.r.preAlign.edgeCorrBefore.toFixed(3)} -> ${res.r.preAlign.edgeCorrAfter.toFixed(3)} (mean ${res.r.preAlign.meanShiftPx}px, max ${res.r.preAlign.maxShiftPx}px, ${res.r.preAlign.activeCells} cells)` });
      }
      if (res.r.gate && res.r.gate.decision !== 'accept') {
        onEvent({ type: 'check', message: `decision gate view ${indexBase + p.vi}: ${res.r.gate.reason} (${(100 * res.r.gate.droppedShare).toFixed(0)}% guarded)` });
      }
      if (p.spec.kind !== 'roof' && p.spec.kind !== 'floor') {
        if (!heroTone) heroTone = computeHeroToneStats(res.r.gen, p.geometry);
        if (p.partBuckets) heroBank = updateHeroToneBank(heroBank, res.r.gen, p.geometry, p.partBuckets);
        if (p.nrm) {
          const valid = new Uint8Array(S * S);
          for (let i = 0; i < valid.length; i++) valid[i] = kept.comp[4 * i + 3] > 0 ? 1 : 0;
          partBank = updatePartAppearanceBank(partBank, res.r.gen, p.nrm, valid, S, S);
        }
      }
      engine.paint(p.spec, kept.comp, detailOf(p.model, S));
      const paidPrice = res.r.providerUsed === 'local' ? 0 : (res.r.cost ?? viewPrice(p, S));
      cost += paidPrice;
      const view: ViewRecord = {
        index: indexBase + p.vi, wave: waveBase + w, spec: p.spec, model: p.model.key, provider: res.r.providerUsed, first: p.isFirst, unknownFraction: p.unknownFraction,
        prompt: promptText(p), left: res.r.left, ignored: kept.ignored, merged: res.r.merged, swatches: p.prompt.swatches, ...(p.prompt.site ? { site: p.prompt.site } : {}), seconds: res.r.seconds,
        ...(p.notes?.length ? { notes: p.notes.map((n) => n.note.text) } : {}), ...(p.refs?.length ? { references: p.refs } : {}),
        price: paidPrice, ...(detailOf(p.model, S) < 1 ? { detail: detailOf(p.model, S) } : {}), clay: p.clay, state: p.sent ?? p.state, edit: p.edit,
        gen: res.r.gen, comp: kept.comp, coverage: engine.atlas.coverage(), predicted: plan.predicted[p.vi],
      };
      views.push(view);
      remember(view.index, p.spec, res.r.gen);
      onEvent({ type: 'view-done', view, cost, elapsed: (performance.now() - t0) / 1000 });
    }
  }
  // Hole pass: texels nothing painted (ground behind props, tops of props, what the planned views missed), from
  // the views that see the most of them and that a model can be expected to paint.
  // Clean-up pass, after it: what players can see that is unpainted or poorly captured (core/defects.ts), from
  // cameras aimed at it out of spots denser than the planned cameras', painting only that.
  for (const pass of ['holes', 'clean'] as const) {
   const holeBudget = (pass === 'holes' ? o.plan.holes : o.plan.cleanup) ?? 0;
   if (holeBudget > 0 && !signal?.aborted) {
    // Candidates: level cameras at eye height aimed at the unpainted patches, then cameras looking steeply down
    // from above (the only ones that see the tops of props, but models rarely paint those views faithfully).
    const cells = engine.atlas.texelGeometry(256);
    const wAttr = engine.level.geometry.getAttribute('weight');
    let repairW: Float32Array | undefined;
    if (wAttr) {
      const triW = new Float32Array(Math.floor(wAttr.count / 3));
      for (let t = 0; t < triW.length; t++) triW[t] = wAttr.getX(3 * t);
      repairW = cellWeights(engine.level.geometry.getAttribute('uv').array, triW, 256);
    }
    let cands: ViewSpec[];
    let full = Infinity;
    if (pass === 'holes') {
      const targets = holeTargets(cells.pos, cells.nrm, engine.atlas.cellQuality(256), 3, 24, repairW);
      cands = [...holeLookViews(engine.level, targets, plan.points), ...holeViews(engine.level, { ...DEFAULT_PLAN, ...o.plan }, plan.points)];
    } else {
      const eyes = samplePlayerPoints(engine.level, { ...DEFAULT_PLAN, ...o.plan, spacing: Math.min(2, o.plan.spacing ?? DEFAULT_PLAN.spacing) });
      // what counts as captured well enough: a view pixel per texel, whatever closer look a player could take
      const detail = fullDetail(cellDensity({ ...cells, texelsPerCell: engine.atlas.size / 256 }, 256), pixelsPerMetre(S, 75));
      full = detail.median;
      const defects = defectMap(cells.pos, cells.nrm, engine.atlas.cellQuality(256), engine.level.bvh, eyes, engine.options.qualityRatio, 60, detail.cells);
      onEvent({ type: 'check', message: `clean-up: of what players can see, ${(100 * defects.unpainted / Math.max(1, defects.seen)).toFixed(1)}% is unpainted and ` +
        `${(100 * defects.poor / Math.max(1, defects.seen)).toFixed(1)}% poorly captured` });
      // a defect cell counts as a hole to aim at; everything else (fine, or seen by nobody) as painted
      const targets = holeTargets(cells.pos, cells.nrm, defects.cls.map((c) => (c ? 0 : 1)), 3, 60, repairW);
      cands = lookViews(engine.level, targets, eyes, 3, 'clean');
    }
    const PROBE = 256;
    const probe = new ViewRenderer(engine.gpu, engine.level, PROBE);
    const shape: ({ sky: number; faces: number; maxFace: number } | undefined)[] = cands.map(() => undefined);
    const used = new Set<number>();
    // How each kind of camera has fared so far in this run, as the share of its work the check let through.
    const trust = { level: 1, steep: 1 };
    const kindOf = (c: ViewSpec) => (Math.abs(c.pitch) > THREE.MathUtils.degToRad(35) ? 'steep' : 'level');
    let paid = 0;
    while (paid < holeBudget && used.size < cands.length && !signal?.aborted) {
      let best = -1, bestScore = 0;
      cands.forEach((c, k) => {
        if (used.has(k)) return;
        probe.renderGeometry(makeCamera(c));
        const { mask } = probe.renderState(null, engine.atlas, engine.options.qualityRatio, full);
        let holes = 0, geo = 0;
        // holes: unpainted pixels; clean-up: pixels this camera would capture clearly better than the texture has them
        const ch = pass === 'holes' ? 2 : 1;
        for (let i = 0; i < mask.length; i += 4) if (mask[i] > 127) { geo++; if (mask[i + ch] < 128) holes++; }
        if (holes < 0.004 * PROBE * PROBE) return;   // under 0.4% of the frame: not worth a call
        let sh = shape[k];
        if (!sh) {   // what doesn't change about a camera: its faces and its sky
          const f = viewFaces(engine.gpu.readF32(probe.geometryTarget, 0), engine.gpu.readF32(probe.geometryTarget, 1), PROBE);
          const shares = f.faces.map((face) => face.cells / (GRID * GRID));
          sh = shape[k] = { sky: 1 - geo / (PROBE * PROBE), faces: shares.length, maxFace: Math.max(0, ...shares) };
        }
        const score = holes * paintability({ pitch: c.pitch, ...sh, context: geo ? 1 - holes / geo : 0 }) * trust[kindOf(c)];
        if (score < 0.03 * PROBE * PROBE) return;    // expected to turn under 3% of a frame into texture: not worth a call
        if (score > bestScore) { bestScore = score; best = k; }
      });
      if (best < 0) break;
      used.add(best);
      const vi = plan.views.length;
      const p = prepareView(engine, { ...cands[best], id: indexBase + vi }, o, false, false, pass === 'clean' ? full : undefined);
      if (p.skip) continue;   // too little of it is paintable at a usable angle: not paid for, and not counted
      plan.views.push({ ...cands[best], id: vi });
      plan.waves.push([vi]);
      plan.viewCells.push({ cells: new Int32Array(0), q: new Float32Array(0) });
      plan.predicted.push(plan.predicted[plan.predicted.length - 1] ?? 0);
      goesLeft.push(0);   // hole views accept merged faces at once; what they replace stays a hole for the next one
      paid++;
      const wave = waveBase + plan.waves.length - 1;
      onEvent({ type: 'view-start', index: indexBase + vi, wave, model: p.model.key, state: p.state });
      try {
        const r = await generate(p, indexBase + vi, vi);
        engine.paint(p.spec, r.comp, detailOf(p.model, S));
        const paidPrice = r.providerUsed === 'local' ? 0 : (r.cost ?? viewPrice(p, S));
        cost += paidPrice;
        const kind = kindOf(p.spec);
        trust[kind] = 0.5 * trust[kind] + 0.5 * (1 - (r.ignored ?? 0));
        const view: ViewRecord = {
          index: indexBase + vi, wave, spec: p.spec, model: p.model.key, provider: r.providerUsed, first: false, unknownFraction: p.unknownFraction,
          prompt: promptText(p), left: r.left, ignored: r.ignored, merged: r.merged, ...(p.prompt.site ? { site: p.prompt.site } : {}), seconds: r.seconds, price: paidPrice,
          ...(p.notes?.length ? { notes: p.notes.map((n) => n.note.text) } : {}), ...(p.refs?.length ? { references: p.refs } : {}), ...(detailOf(p.model, S) < 1 ? { detail: detailOf(p.model, S) } : {}),
          clay: p.clay, state: p.sent ?? p.state, edit: p.edit,
          gen: r.gen, comp: r.comp, coverage: engine.atlas.coverage(), predicted: plan.predicted[vi],
        };
        views.push(view);
        remember(view.index, p.spec, r.gen);
        onEvent({ type: 'view-done', view, cost, elapsed: (performance.now() - t0) / 1000 });
      } catch (e) {
        onEvent({ type: 'error', index: indexBase + vi, message: String((e as Error)?.message ?? e) });
      }
    }
    probe.geometryTarget.dispose();
    probe.stateTarget.dispose();
   }
  }

  // AVM Pose-Ranked Co-Visibility Cleanup Pass: automatically selects up to `covisBudget` (typically 1–2) extra views
  // targeting the largest remaining unpainted/grazing surfaces (e.g., under stair landings, recessed reveals), ranked
  // by deficit area × paintability × pose co-visibility with already-painted anchors — skipping automatically when clean.
  let covisCleanup: CovisCleanupSummary | undefined;
  const covisBudget = o.covisCleanup ?? o.plan.covisCleanup ?? 0;
  if (covisBudget > 0 && !signal?.aborted) {
    const cRes = await runPoseRankedCleanupPass(engine, plan, [...(cont?.views ?? []), ...views], o, {
      maxViews: covisBudget,
      singleImageLock: useSingleImageLock || o.singleImageLock !== false,
      signal,
      indexBase: indexBase + plan.views.length,
      waveBase: waveBase + plan.waves.length,
      generate: (p, idx) => generate(p, idx, undefined, useSingleImageLock || o.singleImageLock !== false),
      onEvent,
      t0,
      costSoFar: () => cost,
      onViewAdded: (view, paidPrice) => {
        cost += paidPrice;
        views.push(view);
        remember(view.index, view.spec, view.gen);
      },
    });
    covisCleanup = cRes.summary;
  }

  const seconds = (performance.now() - t0) / 1000;
  const record: RunRecord = cont
    ? { level: engine.level.name, options: o, views: [...cont.views, ...views], cost: cont.cost + cost, seconds: cont.seconds + seconds,
        ...(covisCleanup ? { covisCleanup } : {}),
        plan: { ...plan, points: plan.points, views: [...cont.plan.views, ...plan.views.map((v, i) => ({ ...v, id: indexBase + i }))],
          waves: [...cont.plan.waves, ...plan.waves.map((wv) => wv.map((vi) => vi + cont.plan.views.length))],
          viewCells: [...cont.plan.viewCells ?? [], ...plan.viewCells], predicted: [...cont.plan.predicted, ...plan.predicted] } }
    : { level: engine.level.name, options: o, plan, views, cost, seconds, ...(covisCleanup ? { covisCleanup } : {}) };
  onEvent({ type: 'done', record });
  return record;
}

export interface PoseRankedCleanupOptions {
  maxViews?: number;
  grazingAbs?: number;
  minDeficitShare?: number;
  singleImageLock?: boolean;
  dry?: boolean;
  signal?: AbortSignal;
  indexBase?: number;
  waveBase?: number;
  generate?: (p: PreparedView, index: number) => Promise<Awaited<ReturnType<typeof generateView>>>;
  onEvent?: (e: PipelineEvent) => void;
  t0?: number;
  costSoFar?: () => number;
  onViewAdded?: (view: ViewRecord, paidPrice: number) => void;
}

/**
 * Execute the AVM Pose-Ranked Co-Visibility Cleanup Pass over the live atlas (either inline at the end of `runPipeline`
 * or standalone on any painted/loaded run via `Session.covisCleanup`).
 */
export async function runPoseRankedCleanupPass(
  engine: Engine,
  plan: Plan,
  anchorViews: ViewRecord[],
  o: PipelineOptions,
  opts: PoseRankedCleanupOptions = {},
): Promise<{ views: ViewRecord[]; summary: CovisCleanupSummary }> {
  const maxViews = Math.max(0, opts.maxViews ?? 2);
  const grazingAbs = opts.grazingAbs ?? 0.075;
  const minDeficitShare = opts.minDeficitShare ?? 0.015;
  const S = engine.size;
  const t0 = opts.t0 ?? performance.now();

  const cells = engine.atlas.texelGeometry(256);
  const wAttr = engine.level.geometry.getAttribute('weight');
  let weights: Float32Array | undefined;
  if (wAttr) {
    const triW = new Float32Array(Math.floor(wAttr.count / 3));
    for (let t = 0; t < triW.length; t++) triW[t] = wAttr.getX(3 * t);
    weights = cellWeights(engine.level.geometry.getAttribute('uv').array, triW, 256);
  }

  const before = findUnpaintedGrazingTargets(cells.pos, cells.nrm, engine.atlas.cellQuality(256), {
    grazingAbs,
    weights,
  });
  const covered = Math.max(1, before.coveredCells);
  const paintedBefore = +(1 - before.unpaintedCells / covered).toFixed(4);
  const grazingBefore = +(before.grazingCells / covered).toFixed(4);

  if (maxViews === 0 || before.targets.length === 0) {
    return {
      views: [],
      summary: {
        viewsAdded: 0,
        paintedBefore,
        paintedAfter: paintedBefore,
        grazingBefore,
        grazingAfter: grazingBefore,
        meanPoseCoVisibility: 0,
        cost: 0,
        candidatesEvaluated: 0,
        cameras: [],
      },
    };
  }

  const cands = buildCleanupCandidates(engine.level, before.targets, plan.points, { perTarget: 3, fov: 75 });
  const sceneDiag = Math.max(1, engine.level.bounds.getSize(new THREE.Vector3()).length());
  const PROBE = 256;
  const probe = new ViewRenderer(engine.gpu, engine.level, PROBE);
  const shape: ({ sky: number; faces: number; maxFace: number } | undefined)[] = cands.map(() => undefined);
  const used = new Set<number>();
  const trust = { level: 1, steep: 1 };
  const kindOf = (c: ViewSpec) => (Math.abs(c.pitch) > THREE.MathUtils.degToRad(35) ? 'steep' : 'level');

  const addedViews: ViewRecord[] = [];
  const anchors: { spec: ViewSpec; cells?: Int32Array }[] = anchorViews.map((v, idx) => ({
    spec: v.spec,
    cells: plan.viewCells?.[idx]?.cells?.length ? plan.viewCells[idx].cells : undefined,
  }));
  const G = plan.grid || 256;
  const coVisScores: number[] = [];
  const selectedCameras: NonNullable<CovisCleanupSummary['cameras']> = [];
  let cleanupCost = 0;
  let nextIndex = opts.indexBase ?? (anchorViews.length ? Math.max(...anchorViews.map((v) => v.index)) + 1 : plan.views.length);
  let nextWave = opts.waveBase ?? plan.waves.length;

  try {
    for (let step = 0; step < maxViews && used.size < cands.length && !opts.signal?.aborted; step++) {
      let best = -1;
      let bestResult: ReturnType<typeof scoreCleanupCandidate> | null = null;

      for (let k = 0; k < cands.length; k++) {
        if (used.has(k)) continue;
        const c = cands[k];
        probe.renderGeometry(makeCamera(c));
        // `cap = grazingAbs`: mask.g < 128 marks pixels that are unpainted OR currently captured below `grazingAbs`
        const { mask } = probe.renderState(null, engine.atlas, engine.options.qualityRatio, grazingAbs);
        const uvq = engine.gpu.readF32(probe.geometryTarget, 2);
        const targetCells = new Uint8Array(G * G);
        let deficitPx = 0, geoPx = 0, cosSum = 0;
        for (let i = 0; i < mask.length; i += 4) {
          if (mask[i] > 127) {
            geoPx++;
            const u = uvq[i], v = uvq[i + 1];
            if (u >= 0 && u <= 1 && v >= 0 && v <= 1) {
              const cx = Math.min(G - 1, Math.floor(u * G));
              const cy = Math.min(G - 1, Math.floor(v * G));
              targetCells[cy * G + cx] = 1;
            }
            if (mask[i + 1] < 128 || mask[i + 2] < 128) {
              // Only credit deficit pixels this cleanup camera actually sees cleanly head-on (no new grazing smears!)
              const qCam = uvq[i + 2], cosCam = Math.max(0, uvq[i + 3]);
              if (qCam >= grazingAbs * 1.15 && cosCam >= 0.30) {
                deficitPx++;
                cosSum += cosCam;
              }
            }
          }
        }
        let sh = shape[k];
        if (!sh) {
          const f = viewFaces(engine.gpu.readF32(probe.geometryTarget, 0), engine.gpu.readF32(probe.geometryTarget, 1), PROBE);
          const shares = f.faces.map((face) => face.cells / (GRID * GRID));
          sh = shape[k] = { sky: 1 - geoPx / (PROBE * PROBE), faces: shares.length, maxFace: Math.max(0, ...shares) };
        }
        const scored = scoreCleanupCandidate({
          candidate: c,
          paintedAnchors: anchors,
          deficitPx,
          geoPx,
          totalPx: PROBE * PROBE,
          shape: sh,
          sceneDiag,
          meanDeficitCos: deficitPx > 0 ? cosSum / deficitPx : 0,
          targetCells,
          trust: trust[kindOf(c)],
          minDeficitShare,
        });
        if (scored.worthPainting && (!bestResult || scored.score > bestResult.score)) {
          best = k;
          bestResult = scored;
        }
      }

      if (best < 0 || !bestResult) break;
      used.add(best);
      const spec = cands[best];
      const lookDir = viewDirection(spec);
      const targetPt: [number, number, number] = [
        +(spec.position[0] + lookDir.x * 3).toFixed(2),
        +(spec.position[1] + lookDir.y * 3).toFixed(2),
        +(spec.position[2] + lookDir.z * 3).toFixed(2),
      ];
      selectedCameras.push({
        position: spec.position.map((v) => +v.toFixed(2)) as [number, number, number],
        target: targetPt,
        fov: spec.fov,
        deficitShare: +bestResult.deficitShare.toFixed(4),
        poseCoVisibility: +bestResult.poseCoVisibility.toFixed(3),
      });
      coVisScores.push(bestResult.poseCoVisibility);

      if (opts.dry) {
        anchors.push({ spec });
        continue;
      }

      const vi = plan.views.length;
      const p = prepareView(engine, { ...spec, id: nextIndex }, { ...o, plainFills: true }, false, false, grazingAbs);
      if (p.skip) continue;
      // Withhold peripheral grazing angles (`cos < 0.28` or `q < grazingAbs`) from cleanup projection so cleanup cameras
      // only write crisp head-on paint into target reveals and never splatter new grazing streaks onto side walls.
      if (p.keep && p.depth) {
        for (let i = 0; i < p.keep.length; i++) {
          if (!p.keep[i]) continue;
          const q = p.cos[i] / Math.max(0.5, p.depth[i]);
          if (p.cos[i] < 0.28 || q < grazingAbs) p.keep[i] = 0;
        }
      }

      plan.views.push({ ...spec, id: vi });
      plan.waves.push([vi]);
      plan.viewCells.push({ cells: new Int32Array(0), q: new Float32Array(0) });
      plan.predicted.push(plan.predicted[plan.predicted.length - 1] ?? 0);
      opts.onEvent?.({
        type: 'check',
        message: `co-vis cleanup ${addedViews.length + 1}/${maxViews}: ${(100 * bestResult.deficitShare).toFixed(1)}% unpainted/grazing · pose affinity ${bestResult.poseCoVisibility.toFixed(2)}`,
      });
      opts.onEvent?.({ type: 'view-start', index: nextIndex, wave: nextWave, model: p.model.key, state: p.state });

      try {
        const jobProv = mergeProviderOptions({
          provider: o.provider,
          providerFallback: o.providerFallback,
          localBackend: o.localBackend,
          localUrl: o.localUrl,
          localModel: o.localModel,
          localWorkflow: o.localWorkflow,
          localTail: o.localTail,
          openrouterModel: o.openrouterModel,
          openrouterVisionModel: o.openrouterVisionModel,
          openrouterUrl: o.openrouterUrl,
          openrouterKey: o.openrouterKey,
        });
        const firstAnchor = anchorViews.find((v) => v.gen?.length && v.spec.kind !== 'roof' && v.spec.kind !== 'floor');
        let cleanupHeroTone: HeroToneStats | undefined;
        if (firstAnchor?.comp?.length) {
          const gMask = new Uint8Array(firstAnchor.comp.length / 4);
          for (let i = 0; i < gMask.length; i++) gMask[i] = firstAnchor.comp[4 * i + 3] > 0 ? 1 : 0;
          cleanupHeroTone = computeHeroToneStats(firstAnchor.gen, gMask);
        }
        const r = opts.generate
          ? await opts.generate(p, nextIndex)
          : await withRetry((attempt) => {
              const locked = shouldUseSingleImageLock({
                singleImageLock: opts.singleImageLock ?? true,
                isFirst: false,
                knownShare: 1 - p.unknownFraction,
              });
              if (locked) {
                p.prompt.site = undefined;
                p.prompt.swatches = undefined;
                p.prompt.references = undefined;
              }
              return generateView(
                p,
                S,
                o.seed + 1000 * attempt + nextIndex,
                o.feather,
                opts.signal,
                undefined,
                undefined,
                undefined,
                undefined,
                jobProv,
                locked ? { cleanReprojection: true, heroTone: cleanupHeroTone } : undefined,
              );
            });
        engine.paint(p.spec, r.comp, detailOf(p.model, S));
        const paidPrice = r.providerUsed === 'local' ? 0 : (r.cost ?? viewPrice(p, S));
        cleanupCost += paidPrice;
        const kind = kindOf(p.spec);
        trust[kind] = 0.5 * trust[kind] + 0.5 * (1 - (r.ignored ?? 0));
        const view: ViewRecord = {
          index: nextIndex,
          wave: nextWave,
          spec: p.spec,
          model: p.model.key,
          provider: r.providerUsed,
          first: false,
          unknownFraction: p.unknownFraction,
          prompt: promptText(p),
          left: r.left,
          ignored: r.ignored,
          merged: r.merged,
          seconds: r.seconds,
          price: paidPrice,
          ...(detailOf(p.model, S) < 1 ? { detail: detailOf(p.model, S) } : {}),
          clay: p.clay,
          state: p.sent ?? p.state,
          edit: p.edit,
          gen: r.gen,
          comp: r.comp,
          coverage: engine.atlas.coverage(),
          predicted: plan.predicted[vi],
        };
        addedViews.push(view);
        anchors.push({ spec: p.spec });
        opts.onViewAdded?.(view, paidPrice);
        opts.onEvent?.({
          type: 'view-done',
          view,
          cost: opts.costSoFar ? opts.costSoFar() : cleanupCost,
          elapsed: (performance.now() - t0) / 1000,
        });
        nextIndex++;
        nextWave++;
      } catch (e) {
        opts.onEvent?.({ type: 'error', index: nextIndex, message: String((e as Error)?.message ?? e) });
      }
    }
  } finally {
    probe.geometryTarget.dispose();
    probe.stateTarget.dispose();
  }

  const after = findUnpaintedGrazingTargets(cells.pos, cells.nrm, engine.atlas.cellQuality(256), {
    grazingAbs,
    weights,
  });
  const paintedAfter = +(1 - after.unpaintedCells / covered).toFixed(4);
  const grazingAfter = +(after.grazingCells / covered).toFixed(4);
  const meanPoseCoVisibility = coVisScores.length
    ? +(coVisScores.reduce((a, b) => a + b, 0) / coVisScores.length).toFixed(3)
    : 0;

  return {
    views: addedViews,
    summary: {
      viewsAdded: opts.dry ? 0 : addedViews.length,
      paintedBefore,
      paintedAfter,
      grazingBefore,
      grazingAfter,
      meanPoseCoVisibility,
      cost: +cleanupCost.toFixed(4),
      candidatesEvaluated: cands.length,
      cameras: selectedCameras,
    },
  };
}
