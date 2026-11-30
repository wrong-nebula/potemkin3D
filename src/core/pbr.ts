/* Modified from Patch Trompe by the Potemkin contributors; see NOTICE and PROVENANCE.md. */
import { runMaterial } from '../providers/fal';
import { MATERIAL_MODEL } from '../providers/models';
import { hasFalAccess, isLocalRoute, type ProviderOptions } from '../providers/router';
import type { Engine } from './engine';
import { bitmapToRGBA, toCanvas } from './image';
import { buildAlignedMaps, unpackLinearPbrChannels, type AlignedMapSource, type ToksvigStats } from './aligned-maps';
import { layoutHash } from './layout';
import { MATERIAL_PRESETS, materialResponse, suggestMaterialPreset, type MaterialAssignments } from './material-presets';
import type { Level } from './scene';
import { cellWeights, surfaceWeights } from './surface-weights';

/**
 * Aligned material maps for the existing paint atlas. PATINA predicts height and roughness in a single call
 * per crop. They share overlap blending and drift removal; normals are differentiated from that height at
 * material-specific physical amplitudes. Albedo is never used directly as height or modified by this stage.
 * `detailMaps` remains the legacy normal-map cleanup path for compatibility and existing callers.
 */
export interface PbrOptions {
  /** Map size in px (the texture's size divided by a whole number; at most the texture's own). */
  size: number;
  seed: number;
  /** Scale of the relief in the normal map. */
  strength: number;
  /** Roughness of a surface the model sees no variation on, and how much of its variation to keep. */
  baseRoughness: number;
  roughnessGain: number;
  /** Tiles sent to the model at the same time. */
  parallel: number;
  /** Estimator route: 'intrinsic' ($0 albedo + geometry decomposition), 'patina' (cloud height/roughness + intrinsic metallic/wear/normals), or 'auto'. */
  mode?: 'auto' | 'intrinsic' | 'patina';
  /** Convex-edge wear & bare-metal exposure strength in `[0, 1]` (default 0.65). */
  wear?: number;
  /** Baked Toksvig normal-variance-to-roughness anti-aliasing strength (`0` = off, `1` = physically calibrated default). */
  toksvig?: number;
}

export const DEFAULT_PBR: PbrOptions = { size: 4096, seed: 7, strength: 1, baseRoughness: 0.88, roughnessGain: 0.9, parallel: 4, mode: 'auto', wear: 0.65, toksvig: 1 };

export interface PbrMaps {
  size: number;
  /** Tangent-space normal map, RGBA8 in glTF image order and glTF's convention (+Y up in the image). */
  normal: Uint8ClampedArray;
  /** glTF occlusion/roughness/metalness packing: R = occlusion (255 before AO), G = roughness, B = metalness. */
  orm: Uint8ClampedArray;
  tiles: number;
  cost: number;
  seconds: number;
  /** Retained source fields let presets be changed without another prediction or cumulative filtering. */
  source?: AlignedMapSource;
  strength?: number;
  /** Baked Toksvig specular anti-aliasing summary & strength used when building `orm`. */
  toksvig?: ToksvigStats;
  toksvigStrength?: number;
}

export function pbrMetadata(maps: PbrMaps) {
  const source = maps.source;
  let roughSum = 0, metalSum = 0, metalPixels = 0, total = 0;
  for (let i = 0; i < maps.orm.length; i += 4) {
    if (!maps.orm[i + 3]) continue;
    total++;
    roughSum += maps.orm[i + 1] / 255;
    const m = maps.orm[i + 2] / 255;
    metalSum += m;
    if (m >= 0.35) metalPixels++;
  }
  return { size: maps.size, tiles: maps.tiles, cost: maps.cost, seconds: maps.seconds, strength: maps.strength,
    meanRoughness: total ? +(roughSum / total).toFixed(4) : 0,
    meanMetalness: total ? +(metalSum / total).toFixed(4) : 0,
    metallicShare: total ? +(metalPixels / total).toFixed(4) : 0,
    ...(maps.toksvig?.applied ? { toksvigLift: maps.toksvig.meanRoughnessDelta } : {}),
    ...(source ? { source: { size: source.size, layoutHash: source.layoutHash, kind: source.kind,
      roughnessBase: source.roughnessBase, defaultRoughness: source.defaultRoughness,
      roughnessMode: source.roughnessMode,
      height: !!source.height, normal: !!source.normal, refinedNormal: !!source.refinedNormal,
      roughness: !!source.roughness, metalness: !!source.metalness, edgeWear: !!source.edgeWear } } : {}) };
}
export type PbrMetadata = ReturnType<typeof pbrMetadata>;

/** Largest image the material model takes, and how far neighbouring tiles overlap (px of the map). */
export const TILE_MAX = 2048;
export const TILE_OVERLAP = 192;

export interface TileLayout {
  /** Tiles per side. */
  n: number;
  /** Side of the square region of the map each tile covers; scaled down to `sent` px for the model. */
  region: number;
  sent: number;
  /** Top-left corner of each tile's region, row by row. */
  tiles: { x: number; y: number; col: number; row: number }[];
}

/** Square tiles covering a `size` px map, overlapping by `overlap` so their seams can be blended away. */
export function tileLayout(size: number, max = TILE_MAX, overlap = TILE_OVERLAP): TileLayout {
  const n = Math.max(1, Math.round(size / max));
  const region = n === 1 ? size : Math.ceil((size + (n - 1) * overlap) / n);
  const tiles: TileLayout['tiles'] = [];
  for (let row = 0; row < n; row++) {
    for (let col = 0; col < n; col++) {
      const at = (k: number) => (n === 1 ? 0 : Math.round((k * (size - region)) / (n - 1)));
      tiles.push({ x: at(col), y: at(row), col, row });
    }
  }
  return { n, region, sent: Math.min(region, max), tiles };
}

/**
 * Lay one tile into the map. Tiles go in row by row; each fades in over the strip it shares with the tile to its
 * left and the one above, so no seam is left where two predictions meet.
 */
export function blendTile(map: Uint8ClampedArray, size: number, tile: Uint8ClampedArray, region: number,
  t: { x: number; y: number; col: number; row: number }, overlap: number) {
  for (let y = 0; y < region; y++) {
    const ay = t.row > 0 && y < overlap ? (y + 0.5) / overlap : 1;
    for (let x = 0; x < region; x++) {
      const a = ay * (t.col > 0 && x < overlap ? (x + 0.5) / overlap : 1);
      const i = 4 * ((t.y + y) * size + t.x + x), j = 4 * (y * region + x);
      for (let c = 0; c < 3; c++) map[i + c] = map[i + c] + (tile[j + c] - map[i + c]) * a;
      map[i + 3] = 255;
    }
  }
}

/**
 * Median of the masked values in a (2r+1)² window around each pixel (Huang's sliding histogram, so the window
 * size costs nothing). Pixels with no masked neighbour keep their own value.
 */
export function medianMasked(src: Uint8Array, mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  const out = new Uint8Array(w * h);
  const hist = new Int32Array(256);
  const coarse = new Int32Array(16);
  for (let y = 0; y < h; y++) {
    hist.fill(0);
    coarse.fill(0);
    let count = 0;
    const y0 = Math.max(0, y - r), y1 = Math.min(h - 1, y + r);
    const column = (x: number, sign: number) => {
      for (let yy = y0; yy <= y1; yy++) {
        const i = yy * w + x;
        if (!mask[i]) continue;
        hist[src[i]] += sign;
        coarse[src[i] >> 4] += sign;
        count += sign;
      }
    };
    for (let x = 0; x <= Math.min(w - 1, r); x++) column(x, 1);
    for (let x = 0; x < w; x++) {
      if (x > 0) {
        if (x + r < w) column(x + r, 1);
        if (x - r - 1 >= 0) column(x - r - 1, -1);
      }
      if (!count) { out[y * w + x] = src[y * w + x]; continue; }
      const target = (count + 1) >> 1;
      let acc = 0, c = 0;
      while (acc + coarse[c] < target) acc += coarse[c++];
      let v = c << 4;
      while (acc + hist[v] < target) acc += hist[v++];
      out[y * w + x] = v;
    }
  }
  return out;
}

const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/**
 * Turn the model's raw prediction into the maps to ship.
 * @param raw RGBA per texel: R, G = the predicted normal's x, y (0-255); B = predicted roughness
 * @param mask 1 where the texture is painted
 */
export function detailMaps(raw: Uint8ClampedArray, mask: Uint8Array, size: number,
  o: Pick<PbrOptions, 'strength' | 'baseRoughness' | 'roughnessGain'> = DEFAULT_PBR): { normal: Uint8ClampedArray; orm: Uint8ClampedArray } {
  // 1. A coarse copy (about 1024 px a side): each cell is the mean of its painted texels.
  const f = Math.max(1, Math.round(size / 1024));
  const lw = Math.ceil(size / f);
  const lo = [new Uint8Array(lw * lw), new Uint8Array(lw * lw), new Uint8Array(lw * lw)];
  const some = new Uint8Array(lw * lw), all = new Uint8Array(lw * lw);
  for (let ly = 0; ly < lw; ly++) {
    for (let lx = 0; lx < lw; lx++) {
      let n = 0, cells = 0, s0 = 0, s1 = 0, s2 = 0;
      for (let y = ly * f; y < Math.min(size, (ly + 1) * f); y++) {
        for (let x = lx * f; x < Math.min(size, (lx + 1) * f); x++) {
          cells++;
          if (!mask[y * size + x]) continue;
          const i = 4 * (y * size + x);
          s0 += raw[i]; s1 += raw[i + 1]; s2 += raw[i + 2];
          n++;
        }
      }
      const k = ly * lw + lx;
      if (n) { lo[0][k] = Math.round(s0 / n); lo[1][k] = Math.round(s1 / n); lo[2][k] = Math.round(s2 / n); some[k] = 1; }
      all[k] = n === cells ? 1 : 0;
    }
  }
  // 2. The lean of each island: a 9-cell median follows it right up to the island's edge and ignores thin relief.
  const med = lo.map((c) => medianMasked(c, some, lw, lw, 4));
  // 3. Trust: none near unpainted texels or where the lean jumps (two islands packed side by side), since the
  //    model draws a bevel along every island's edge; full inside.
  let trust = new Float32Array(lw * lw);
  for (let y = 0; y < lw; y++) {
    for (let x = 0; x < lw; x++) {
      const k = y * lw + x;
      let t = all[k] ? 1 : 0;
      for (let dy = -2; dy <= 2 && t > 0; dy++) {
        for (let dx = -2; dx <= 2 && t > 0; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= lw || yy >= lw) continue;   // the map's border is not an island's edge
          const j = yy * lw + xx;
          if (!all[j]) { t = 0; break; }
          if (Math.abs(dx) > 1 || Math.abs(dy) > 1) continue;
          const jump = Math.max(Math.abs(med[0][k] - med[0][j]), Math.abs(med[1][k] - med[1][j])) / 127.5;
          t = Math.min(t, 1 - smoothstep(0.06, 0.16, jump));
        }
      }
      trust[k] = t;
    }
  }
  for (const [dxs, dys] of [[1, 0], [0, 1]]) {   // soften: 3-cell box blur, one axis at a time
    const next = new Float32Array(lw * lw);
    for (let y = 0; y < lw; y++) {
      for (let x = 0; x < lw; x++) {
        let s = 0;
        for (let d = -1; d <= 1; d++) {
          const xx = Math.min(lw - 1, Math.max(0, x + d * dxs)), yy = Math.min(lw - 1, Math.max(0, y + d * dys));
          s += trust[yy * lw + xx];
        }
        next[y * lw + x] = s / 3;
      }
    }
    trust = next;
  }
  // 4. Full size: prediction minus the (bilinearly enlarged) lean, scaled by trust.
  const normal = new Uint8ClampedArray(size * size * 4);
  const orm = new Uint8ClampedArray(size * size * 4);
  const base = Math.round(255 * o.baseRoughness);
  for (let y = 0; y < size; y++) {
    const fy = Math.min(lw - 1, Math.max(0, (y + 0.5) / f - 0.5));
    const y0 = Math.floor(fy), y1 = Math.min(lw - 1, y0 + 1), ty = fy - y0;
    for (let x = 0; x < size; x++) {
      const p = y * size + x, i = 4 * p;
      normal[i] = normal[i + 1] = 128; normal[i + 2] = normal[i + 3] = 255;
      orm[i] = 255; orm[i + 1] = base; orm[i + 2] = 0; orm[i + 3] = 255;
      if (!mask[p]) continue;
      const fx = Math.min(lw - 1, Math.max(0, (x + 0.5) / f - 0.5));
      const x0 = Math.floor(fx), x1 = Math.min(lw - 1, x0 + 1), tx = fx - x0;
      const a = y0 * lw + x0, b = y0 * lw + x1, c = y1 * lw + x0, d = y1 * lw + x1;
      const wa = (1 - tx) * (1 - ty), wb = tx * (1 - ty), wc = (1 - tx) * ty, wd = tx * ty;
      const t = trust[a] * wa + trust[b] * wb + trust[c] * wc + trust[d] * wd;
      if (t <= 0) continue;
      const lean = (m: Uint8Array) => m[a] * wa + m[b] * wb + m[c] * wc + m[d] * wd;
      let nx = ((raw[i] - lean(med[0])) / 127.5) * t * o.strength;
      let ny = ((raw[i + 1] - lean(med[1])) / 127.5) * t * o.strength;
      const len = Math.hypot(nx, ny);
      if (len > 0.85) { nx *= 0.85 / len; ny *= 0.85 / len; }
      normal[i] = 127.5 + 127.5 * nx;
      normal[i + 1] = 127.5 + 127.5 * ny;
      normal[i + 2] = 127.5 + 127.5 * Math.sqrt(1 - nx * nx - ny * ny);
      orm[i + 1] = Math.min(255, Math.max(64, base + o.roughnessGain * t * (raw[i + 2] - lean(med[2]))));
    }
  }
  return { normal, orm };
}

/** What `makePbr` would send: tiles with something painted on them, and fal's listed price for those. */
export function pbrQuote(textureSize: number, size = DEFAULT_PBR.size) {
  const s = Math.min(size, textureSize);
  const l = tileLayout(s);
  const megapixels = (l.tiles.length * l.sent * l.sent) / 1e6;
  return { size: s, tiles: l.tiles.length, cost: megapixels * MATERIAL_MODEL.price };
}

/** Remove broad prediction drift while keeping height and roughness in one shared crop/layout. */
export function alignedHeightSource(raw: Uint8ClampedArray, mask: Uint8Array, size: number, uvHash: string,
  baseRoughness = DEFAULT_PBR.baseRoughness, roughnessGain = DEFAULT_PBR.roughnessGain): AlignedMapSource {
  const step = Math.max(1, Math.round(size / 1024)), lowSize = Math.ceil(size / step);
  const lowHeight = new Uint8Array(lowSize * lowSize), lowRough = new Uint8Array(lowSize * lowSize), covered = new Uint8Array(lowSize * lowSize);
  for (let ly = 0; ly < lowSize; ly++) for (let lx = 0; lx < lowSize; lx++) {
    let h = 0, r = 0, n = 0;
    for (let y = ly * step; y < Math.min(size, (ly + 1) * step); y++) for (let x = lx * step; x < Math.min(size, (lx + 1) * step); x++) {
      const p = y * size + x;
      if (mask[p]) { h += raw[p * 4]; r += raw[p * 4 + 1]; n++; }
    }
    const p = ly * lowSize + lx;
    if (n) { lowHeight[p] = h / n; lowRough[p] = r / n; covered[p] = 1; }
  }
  const hMedian = medianMasked(lowHeight, covered, lowSize, lowSize, 4);
  const rMedian = medianMasked(lowRough, covered, lowSize, lowSize, 4);
  const height = new Uint8ClampedArray(size * size * 4), roughness = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const p = y * size + x, i = p * 4;
    const fx = Math.max(0, Math.min(lowSize - 1, (x + .5) / step - .5)), fy = Math.max(0, Math.min(lowSize - 1, (y + .5) / step - .5));
    const x0 = Math.floor(fx), y0 = Math.floor(fy), x1 = Math.min(x0 + 1, lowSize - 1), y1 = Math.min(y0 + 1, lowSize - 1), tx = fx - x0, ty = fy - y0;
    const median = (m: Uint8Array) => m[y0 * lowSize + x0] * (1 - tx) * (1 - ty) + m[y0 * lowSize + x1] * tx * (1 - ty) + m[y1 * lowSize + x0] * (1 - tx) * ty + m[y1 * lowSize + x1] * tx * ty;
    // Predicting across a gap often creates a bevel. Suppress it at the painted region's boundary.
    let trust = mask[p] ? 1 : 0;
    for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
      const xx = x + dx * 2, yy = y + dy * 2;
      if (xx >= 0 && yy >= 0 && xx < size && yy < size && !mask[yy * size + xx]) trust = 0;
    }
    height[i] = height[i + 1] = height[i + 2] = 128 + (raw[i] - median(hMedian)) * trust;
    height[i + 3] = mask[p] ? 255 : 0;
    roughness[i] = roughness[i + 3] = 255;
    roughness[i + 1] = 128 + (raw[i + 1] - median(rMedian)) * roughnessGain * trust;
  }
  return { size, layoutHash: uvHash, kind: 'predicted-height', height, roughness, roughnessBase: 128 / 255, defaultRoughness: baseRoughness };
}

const COPPER_ALLOY_RE = /\b(copper|bronze|gunmetal|brass|bell[- ]?metal|patina|verdigris)\b/i;
const POLISHED_METAL_RE = /\b(chrome|chromium|mirror|polished|burnished|nickel|silver|gold)\b/i;
const MACHINED_METAL_RE = /\b(machined|turned|lathe|brushed|stainless|spindle|stem|shaft|piston|rod|blade|barrel|aluminum|aluminium|titanium)\b/i;
const CAST_ROUGH_METAL_RE = /\b(cast[- ]?iron|forged|wrought|galvanized|galvanised|zinc|weathered[- ]?iron|heavy[- ]?iron|raw[- ]?iron|iron|bolt|bolts|nut|nuts|rivet|rivets|flange|chain|anvil|girder|beam|rail|hinge|pipe|yoke)\b/i;
const BARE_METAL_RE = /\b(bare|polished|brushed|forged|stainless|chrome|chromium|brass|bronze|gunmetal|copper|steel|iron|aluminum|aluminium|titanium|metal|blade|barrel|anvil|chain|pipe|girder|beam|rail|hinge|bolt|bolts|nut|nuts|rivet|rivets|spindle|stem|shaft|rod|galvanized|galvanised|zinc|nickel|silver|gold)\b/i;
const COATED_METAL_RE = /\b(painted[- ]?metal|painted[- ]?iron|painted[- ]?steel|coated[- ]?metal|coated[- ]?steel|powder[- ]?coated|lacquered[- ]?metal|locker|cabinet|console|hull|chassis|armour|armor|visor|turret|rover|mech|robot|gantry|crane|shutter|door[- ]?frame|window[- ]?frame|grille|vent|duct)\b/i;
const GLAZED_ENAMEL_RE = /\b(enamel|glazed|ceramic|porcelain|glass|lens|dial|gauge[- ]?face|tile|tiled|terracotta|vitreous)\b/i;
const ELASTOMER_GASKET_RE = /\b(rubber|gasket|packing|graphite|neoprene|silicone|seal|o[- ]?ring|hose|tire|tyre|plastic|polymer|vinyl|bakelite|pvc|acrylic|resin|leather|asphalt|tarmac|tar|bitumen|carbon)\b/i;
const WOOD_RE = /\b(wood|wooden|timber|plank|board|bark|cypress|oak|pine|cedar|plywood)\b/i;
const FABRIC_RE = /\b(cloth|fabric|canvas|tarp|rope|cord|linen|cotton|wool|felt|carpet|rug|moss|leaf|leaves|foliage|grass)\b/i;
const DIELECTRIC_RE = /\b(stone|sandstone|limestone|granite|marble|slate|brick|plaster|stucco|concrete|cement|mortar|grout|cobble|paving|tile|terracotta|ceramic|porcelain|enamel|glass|wood|wooden|timber|plank|board|bark|leaf|leaves|foliage|grass|moss|sand|dirt|soil|clay|cloth|fabric|canvas|tarp|rope|cord|leather|skin|flesh|rubber|gasket|graphite|packing|plastic|polymer|vinyl|bakelite|foam|asphalt|tarmac)\b/i;
const WEATHERED_MOD_RE = /\b(weathered|aged|oxidized|oxidised|tarnished|rusty|rusted|corroded|grimy|dirty|antique|rough|matte|chalky|cast|forged|raw|heavy|patina|worn|dockyard|industrial)\b/i;
const OILED_MOD_RE = /\b(oil|oiled|oily|grease|greased|greasy|lubricated|wet|damp)\b/i;
const GLOSS_MOD_RE = /\b(polished|gloss|glossy|mirror|chrome|burnished|lacquer|lacquered)\b/i;

export interface GltfMaterialPrior {
  roughness: number;
  metalness: number;
  authored?: boolean;
}

export interface MaterialPrior {
  baseMetal: number;
  wearMetal: number;
  baseRough: number;
  coated: boolean;
  dielectric: boolean;
  copperAlloy: boolean;
  oiled: boolean;
  materialClass:
    | 'bare-metal'
    | 'copper-alloy'
    | 'coated-metal'
    | 'glazed'
    | 'elastomer'
    | 'mineral'
    | 'wood'
    | 'fabric'
    | 'authored'
    | 'unknown';
}

/**
 * Resolve a physically calibrated material prior for a part label from:
 * 1. Explicit artist preset (`presets`), refined by surface-finish words in `rawName` (oxidized, weathered, oiled, cast, machined).
 * 2. Rich semantic material taxonomy (copper alloys, bare ferrous/machined metals, painted/coated metals, elastomers/gaskets, enamel/glazed, timber, fabric, mineral).
 * 3. Authored glTF material PBR factors (`gltfPrior`) on generically named meshes.
 */
export function classifyMaterialPrior(
  rawName: string,
  presets: MaterialAssignments,
  baseRoughness: number,
  gltfPrior?: GltfMaterialPrior,
): MaterialPrior {
  const name = rawName ?? '';
  const explicit = presets[name];
  const assigned = explicit ?? suggestMaterialPreset(name);
  const resp = materialResponse(name, presets);
  const isWeathered = WEATHERED_MOD_RE.test(name);
  const isOiled = OILED_MOD_RE.test(name);
  const isGloss = GLOSS_MOD_RE.test(name);
  const isCopper = COPPER_ALLOY_RE.test(name);

  if (assigned === 'metal') {
    let baseRough = 0.36;
    let baseMetal = Math.max(0.86, resp.metalness ?? 0.88);
    if (POLISHED_METAL_RE.test(name)) {
      baseRough = 0.20;
      baseMetal = 0.96;
    } else if (isCopper) {
      baseRough = isWeathered ? 0.50 : 0.44;
      baseMetal = isWeathered ? 0.82 : 0.88;
    } else if (MACHINED_METAL_RE.test(name)) {
      baseRough = isOiled ? 0.36 : isWeathered ? 0.42 : 0.34;
      baseMetal = isOiled ? 0.84 : 0.90;
    } else if (CAST_ROUGH_METAL_RE.test(name)) {
      baseRough = isWeathered ? 0.52 : 0.46;
      baseMetal = isWeathered ? 0.82 : 0.86;
    }
    return {
      baseMetal,
      wearMetal: 0.96,
      baseRough,
      coated: false,
      dielectric: false,
      copperAlloy: isCopper,
      oiled: isOiled,
      materialClass: isCopper ? 'copper-alloy' : 'bare-metal',
    };
  }
  if (assigned === 'painted-metal') {
    const baseRough = isGloss ? 0.36 : isWeathered ? 0.62 : 0.54;
    return {
      baseMetal: 0,
      wearMetal: 0.82,
      baseRough,
      coated: true,
      dielectric: false,
      copperAlloy: false,
      oiled: isOiled,
      materialClass: 'coated-metal',
    };
  }
  if (assigned === 'hard-surface') {
    const bare = BARE_METAL_RE.test(name) && !/\bpainted\b/i.test(name);
    return {
      baseMetal: bare ? 0.84 : 0,
      wearMetal: bare ? 0.94 : 0.68,
      baseRough: bare ? (isWeathered ? 0.48 : 0.38) : (isWeathered ? 0.58 : 0.48),
      coated: !bare,
      dielectric: false,
      copperAlloy: isCopper,
      oiled: isOiled,
      materialClass: bare ? (isCopper ? 'copper-alloy' : 'bare-metal') : 'coated-metal',
    };
  }
  if (assigned) {
    const presetRough = MATERIAL_PRESETS[assigned].roughness;
    const baseRough = assigned === 'glazed-tile' && isWeathered ? Math.max(presetRough, 0.40) : presetRough;
    const materialClass = assigned === 'glazed-tile' ? 'glazed' : assigned === 'timber' ? 'wood' : assigned === 'fabric' ? 'fabric' : 'mineral';
    return {
      baseMetal: 0,
      wearMetal: 0,
      baseRough,
      coated: false,
      dielectric: true,
      copperAlloy: false,
      oiled: isOiled,
      materialClass,
    };
  }

  // Unassigned semantic taxonomy (checked in physical specificity order so rubber gaskets & enamel dials never leak into metal).
  if (ELASTOMER_GASKET_RE.test(name)) {
    const baseRough = isOiled ? 0.52 : /\b(plastic|bakelite|acrylic|vinyl|resin)\b/i.test(name) ? 0.46 : 0.74;
    return { baseMetal: 0, wearMetal: 0, baseRough, coated: false, dielectric: true, copperAlloy: false, oiled: isOiled, materialClass: 'elastomer' };
  }
  if (GLAZED_ENAMEL_RE.test(name)) {
    return { baseMetal: 0, wearMetal: 0, baseRough: isWeathered ? 0.44 : 0.34, coated: false, dielectric: true, copperAlloy: false, oiled: isOiled, materialClass: 'glazed' };
  }
  if (COATED_METAL_RE.test(name) || (/\b(painted|coated|lacquered)\b/i.test(name) && BARE_METAL_RE.test(name))) {
    const baseRough = isGloss ? 0.36 : isWeathered ? 0.62 : 0.54;
    return { baseMetal: 0, wearMetal: 0.80, baseRough, coated: true, dielectric: false, copperAlloy: false, oiled: isOiled, materialClass: 'coated-metal' };
  }
  if (DIELECTRIC_RE.test(name) && !BARE_METAL_RE.test(name)) {
    const materialClass = WOOD_RE.test(name) ? 'wood' : FABRIC_RE.test(name) ? 'fabric' : 'mineral';
    const baseRough = materialClass === 'wood' ? 0.68 : materialClass === 'fabric' ? 0.88 : baseRoughness;
    return { baseMetal: 0, wearMetal: 0, baseRough, coated: false, dielectric: true, copperAlloy: false, oiled: isOiled, materialClass };
  }
  if (isCopper) {
    const baseRough = isGloss ? 0.24 : isWeathered ? 0.50 : 0.44;
    return { baseMetal: isWeathered ? 0.82 : 0.88, wearMetal: 0.96, baseRough, coated: false, dielectric: false, copperAlloy: true, oiled: isOiled, materialClass: 'copper-alloy' };
  }
  if (BARE_METAL_RE.test(name) && !/\bpainted\b/i.test(name)) {
    let baseMetal = 0.88, baseRough = 0.38;
    if (POLISHED_METAL_RE.test(name)) { baseMetal = 0.96; baseRough = 0.20; }
    else if (MACHINED_METAL_RE.test(name)) { baseMetal = isOiled ? 0.84 : 0.90; baseRough = isOiled ? 0.36 : isWeathered ? 0.42 : 0.34; }
    else if (CAST_ROUGH_METAL_RE.test(name)) { baseMetal = isWeathered ? 0.82 : 0.86; baseRough = isWeathered ? 0.54 : 0.46; }
    return { baseMetal, wearMetal: 0.96, baseRough, coated: false, dielectric: false, copperAlloy: false, oiled: isOiled, materialClass: 'bare-metal' };
  }
  if (gltfPrior?.authored) {
    const m = Math.min(1, Math.max(0, gltfPrior.metalness));
    const r = Math.min(0.96, Math.max(0.16, gltfPrior.roughness));
    const dielectric = m < 0.15;
    const coated = m >= 0.15 && m < 0.55;
    return { baseMetal: m, wearMetal: dielectric ? 0 : Math.max(0.75, m), baseRough: r, coated, dielectric, copperAlloy: false, oiled: isOiled, materialClass: 'authored' };
  }
  return { baseMetal: -1, wearMetal: 0.45, baseRough: baseRoughness, coated: false, dielectric: false, copperAlloy: false, oiled: isOiled, materialClass: 'unknown' };
}

/**
 * Material-aware intrinsic-decomposition PBR estimator (#6) conditioned on consolidated `albedo` + 3D `geometry` (`pos`, `nrm`),
 * geometry prepasses (`openness`, `curvature`, `faceClass`), part semantics (`labels`, `presets`), and authored glTF `partPbr`.
 * Decomposes iron-oxide rust, copper/bronze verdigris patina, chipped-paint bare-metal exposure, dark cavity grime & oil sheen,
 * aligned `height` (preserving POM), `roughness` (absolute physical scale), `metalness`, `refinedNormal` and `edgeWear`.
 */
export function estimateIntrinsicPbr(
  albedo: ArrayLike<number>,
  mask: ArrayLike<number>,
  geometry: { pos: Float32Array; nrm: Float32Array },
  uvHash: string,
  opts: {
    size: number;
    labels: string[];
    presets?: MaterialAssignments;
    partPbr?: readonly GltfMaterialPrior[];
    openness?: ArrayLike<number>;
    curvature?: ArrayLike<number>;
    faceClass?: ArrayLike<number>;
    baseRoughness?: number;
    roughnessGain?: number;
    wear?: number;
  },
): AlignedMapSource {
  const { size, labels } = opts;
  const presets = opts.presets ?? {};
  const baseRoughness = opts.baseRoughness ?? DEFAULT_PBR.baseRoughness;
  const roughnessGain = opts.roughnessGain ?? DEFAULT_PBR.roughnessGain;
  const wearGain = opts.wear ?? DEFAULT_PBR.wear ?? 0.65;
  const N = size * size;

  const height = new Uint8ClampedArray(N * 4);
  const roughness = new Uint8ClampedArray(N * 4);
  const metalness = new Uint8ClampedArray(N * 4);
  const refinedNormal = new Uint8ClampedArray(N * 4);
  const edgeWear = new Uint8ClampedArray(N * 4);

  const partPrior = labels.map((raw, idx) => classifyMaterialPrior(raw, presets, baseRoughness, opts.partPbr?.[idx]));
  const fallbackPrior: MaterialPrior = { baseMetal: -1, wearMetal: 0.45, baseRough: baseRoughness, coated: false, dielectric: false, copperAlloy: false, oiled: false, materialClass: 'unknown' };

  // Precompute integer part IDs, luminance, saturation, rust/verdigris oxide cues, and per-part mean saturation in one linear pass.
  const partIds = new Int16Array(N);
  const lum = new Float32Array(N);
  const sat = new Float32Array(N);
  const rust = new Float32Array(N);
  const verdigris = new Float32Array(N);
  const trust = new Float32Array(N);
  const partSatSum = new Float64Array(Math.max(1, labels.length));
  const partSatCnt = new Uint32Array(Math.max(1, labels.length));

  for (let i = 0; i < N; i++) {
    const valid = mask[i] && geometry.nrm[4 * i + 3] >= 0.5;
    const pIdx = valid ? Math.max(0, Math.round(geometry.pos[4 * i + 3]) - 1) : -1;
    partIds[i] = pIdx;
    const r = albedo[4 * i] / 255, g = albedo[4 * i + 1] / 255, b = albedo[4 * i + 2] / 255;
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    lum[i] = y;
    const hi = Math.max(r, g, b), lo = Math.min(r, g, b);
    const s = hi > 1e-4 ? (hi - lo) / hi : 0;
    sat[i] = s;
    if (pIdx >= 0 && pIdx < partSatCnt.length) {
      partSatSum[pIdx] += s;
      partSatCnt[pIdx]++;
    }
    // Smooth continuous iron-oxide rust / yellow-ochre FeOOH / warm-tan oxide detection (applied only to non-copper parts below;
    // bare ferrous steel/iron is strictly achromatic, so even subtle warm tan/ochre tint is dielectric oxide, NEVER metallic gold!).
    const warmChroma = (r - b) / Math.max(0.08, hi);
    const warmHue = r >= g * 1.01 && g >= b * 1.02 && y < 0.76;
    const deepHue = r >= g * 1.20 && r >= b * 1.32 && y < 0.56;
    if (warmHue || deepHue) {
      const t = Math.min(1, Math.max(0, (warmChroma - 0.055) / (0.185 - 0.055)));
      const smooth = t * t * (3 - 2 * t);
      rust[i] = deepHue ? Math.max(smooth, Math.min(1, warmChroma * 1.65)) : smooth;
    } else {
      rust[i] = 0;
    }
    // Powdery turquoise / sea-green copper carbonate verdigris (gated to copper/bronze alloys below so teal paint isn't affected).
    verdigris[i] = g > r * 1.18 && b > r * 1.08 && s > 0.20 && y > 0.16 && y < 0.82
      ? Math.min(1, ((Math.min(g, b) - r) / Math.max(0.08, hi)) * 2.2)
      : 0;
  }
  const partMeanSat = Float32Array.from(partSatSum, (sum, k) => (partSatCnt[k] ? sum / partSatCnt[k] : 0));

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      if (partIds[i] < 0) continue;
      let ok = 1;
      for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1], [-2, 0], [2, 0], [0, -2], [0, 2]] as const) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= size || ny >= size || partIds[ny * size + nx] < 0) {
          ok = Math.abs(dx) + Math.abs(dy) <= 1 ? 0 : Math.min(ok, 0.45);
        }
      }
      trust[i] = ok;
    }
  }

  // Resolution-aware separable same-part, same-normal bilateral smoothing (`macroStep = 1` at <=2K, `2` at 4K, `4` at 8K)
  // so sand-cast grit, flaking paint ledges, and rust pitting retain physical micro-relief across 2K, 4K, and 8K atlases.
  const macroStep = Math.max(1, Math.round(size / 2048));
  const tapOffsets = macroStep > 1
    ? [-2 * macroStep, -macroStep, -1, 1, macroStep, 2 * macroStep]
    : [-2, -1, 1, 2];
  const tmpLum = Float32Array.from(lum);
  const { nrm } = geometry;
  for (let y = 0; y < size; y++) {
    const row = y * size;
    for (let x = 0; x < size; x++) {
      const i = row + x;
      if (!trust[i]) continue;
      const pIdx = partIds[i];
      const ni = 4 * i;
      const nx0 = nrm[ni], ny0 = nrm[ni + 1], nz0 = nrm[ni + 2];
      let acc = lum[i] * 2, wSum = 2;
      for (let t = 0; t < tapOffsets.length; t++) {
        const xx = x + tapOffsets[t];
        if (xx < 0 || xx >= size) continue;
        const j = row + xx;
        if (partIds[j] !== pIdx) continue;
        const nj = 4 * j;
        if (nx0 * nrm[nj] + ny0 * nrm[nj + 1] + nz0 * nrm[nj + 2] < 0.85) continue;
        acc += lum[j]; wSum += 1;
      }
      tmpLum[i] = acc / wSum;
    }
  }
  const smoothLum = Float32Array.from(tmpLum);
  for (let y = 0; y < size; y++) {
    const row = y * size;
    for (let x = 0; x < size; x++) {
      const i = row + x;
      if (!trust[i]) continue;
      const pIdx = partIds[i];
      const ni = 4 * i;
      const nx0 = nrm[ni], ny0 = nrm[ni + 1], nz0 = nrm[ni + 2];
      let acc = tmpLum[i] * 2, wSum = 2;
      for (let t = 0; t < tapOffsets.length; t++) {
        const yy = y + tapOffsets[t];
        if (yy < 0 || yy >= size) continue;
        const j = yy * size + x;
        if (partIds[j] !== pIdx) continue;
        const nj = 4 * j;
        if (nx0 * nrm[nj] + ny0 * nrm[nj + 1] + nz0 * nrm[nj + 2] < 0.85) continue;
        acc += tmpLum[j]; wSum += 1;
      }
      smoothLum[i] = acc / wSum;
    }
  }

  // Zero-extra-memory coarse separable band (`coarseStep = 3 * macroStep`, i.e. ±12/±24 px at 8K):
  // reuse `tmpLum` for horizontal coarse smooth, then evaluate vertical coarse smooth on the fly in the main loop.
  const coarseStep = macroStep * 3;
  const coarseTaps = [-2 * coarseStep, -coarseStep, coarseStep, 2 * coarseStep];
  for (let y = 0; y < size; y++) {
    const row = y * size;
    for (let x = 0; x < size; x++) {
      const i = row + x;
      if (!trust[i]) { tmpLum[i] = smoothLum[i]; continue; }
      const pIdx = partIds[i];
      const ni = 4 * i;
      const nx0 = nrm[ni], ny0 = nrm[ni + 1], nz0 = nrm[ni + 2];
      let acc = smoothLum[i] * 2, wSum = 2;
      for (let t = 0; t < 4; t++) {
        const xx = x + coarseTaps[t];
        if (xx < 0 || xx >= size) continue;
        const j = row + xx;
        if (partIds[j] !== pIdx) continue;
        const nj = 4 * j;
        if (nx0 * nrm[nj] + ny0 * nrm[nj + 1] + nz0 * nrm[nj + 2] < 0.85) continue;
        acc += smoothLum[j]; wSum += 1;
      }
      tmpLum[i] = acc / wSum;
    }
  }

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const p = y * size + x, i = 4 * p;
      height[i] = height[i + 1] = height[i + 2] = 128;
      height[i + 3] = mask[p] ? 255 : 0;
      roughness[i] = roughness[i + 3] = 255; roughness[i + 1] = 128;
      metalness[i + 3] = 255;
      refinedNormal[i] = refinedNormal[i + 1] = 128; refinedNormal[i + 2] = refinedNormal[i + 3] = 255;
      edgeWear[i + 3] = 255;

      const label = partIds[p];
      if (label < 0) continue;
      const prior = partPrior[label] ?? fallbackPrior;
      const open = opts.openness ? opts.openness[p] : 0.78;
      const curv = opts.curvature ? opts.curvature[p] : 0;
      const cls = opts.faceClass ? Math.round(opts.faceClass[p]) : 1;   // 5 = hard-surface

      // Local normal crease + multi-scale high-pass & medium-pass luminance contrast across same-part neighbours.
      let microVar = 0, nCrease = 0, nNbr = 0;
      const nx0 = nrm[i], ny0 = nrm[i + 1], nz0 = nrm[i + 2];
      const sameNormalLum = (nx: number, ny: number, countVar = true): number => {
        if (nx < 0 || ny < 0 || nx >= size || ny >= size) return lum[p];
        const j = ny * size + nx;
        if (partIds[j] !== label) return lum[p];
        const nj = 4 * j;
        const dot = nx0 * nrm[nj] + ny0 * nrm[nj + 1] + nz0 * nrm[nj + 2];
        if (dot < 0.85) { if (countVar) nCrease = Math.max(nCrease, 1 - Math.max(0, dot)); return lum[p]; }
        if (countVar) { microVar += Math.abs(lum[j] - lum[p]); nNbr++; }
        return lum[j];
      };
      const lL = sameNormalLum(x - 1, y), lR = sameNormalLum(x + 1, y);
      const lD = sameNormalLum(x, y - 1), lU = sameNormalLum(x, y + 1);
      let gradX = (lR - lL) * trust[p];
      let gradY = (lU - lD) * trust[p];
      if (macroStep > 1) {
        const mL = sameNormalLum(x - macroStep, y, false), mR = sameNormalLum(x + macroStep, y, false);
        const mD = sameNormalLum(x, y - macroStep, false), mU = sameNormalLum(x, y + macroStep, false);
        const step2 = macroStep * 2;
        const cL = sameNormalLum(x - step2, y, false), cR = sameNormalLum(x + step2, y, false);
        const cD = sameNormalLum(x, y - step2, false), cU = sameNormalLum(x, y + step2, false);
        gradX = (0.35 * (lR - lL) + 0.70 * (mR - mL) + 0.65 * (cR - cL)) * trust[p];
        gradY = (0.35 * (lU - lD) + 0.70 * (mU - mD) + 0.65 * (cU - cD)) * trust[p];
      }
      const meanVar = nNbr > 0 ? microVar / nNbr : 0;
      const highPass = (lum[p] - smoothLum[p]) * trust[p];
      let coarseAcc = tmpLum[p] * 2, coarseW = 2;
      if (trust[p] > 0) {
        for (let t = 0; t < 4; t++) {
          const yy = y + coarseTaps[t];
          if (yy < 0 || yy >= size) continue;
          const j = yy * size + x;
          if (partIds[j] !== label) continue;
          const nj = 4 * j;
          if (nx0 * nrm[nj] + ny0 * nrm[nj + 1] + nz0 * nrm[nj + 2] < 0.85) continue;
          coarseAcc += tmpLum[j]; coarseW += 1;
        }
      }
      const medPass = (smoothLum[p] - coarseAcc / coarseW) * trust[p];

      // 1. Convex-edge wear (`edgeWear` R): exposed ridges (`curv * open` + 3D dihedral creases + bright chip edges).
      const chip = Math.max(0, highPass) * 2.2;
      const wear = Math.min(1, Math.max(0, wearGain * (0.75 * curv * Math.max(0.25, open) + 0.45 * nCrease * open + 0.35 * chip * (curv > 0.08 ? 1 : 0.25))));
      edgeWear[i] = edgeWear[i + 1] = edgeWear[i + 2] = Math.round(255 * wear);

      // 2. Physical surface-state cues: iron-oxide rust (ferrous/coated parts), copper/bronze verdigris patina, chipped-paint bare metal, cavity grime/oil.
      const oxide = prior.copperAlloy ? verdigris[p] : rust[p];
      const r0 = albedo[i] / 255, g0 = albedo[i + 1] / 255, b0 = albedo[i + 2] / 255;
      const isAchromaticSteel = sat[p] < 0.09 && lum[p] > 0.42 && lum[p] < 0.88 && oxide < 0.06 && g0 <= Math.max(r0, b0) * 1.03;
      const paintedChipCue = prior.coated && partMeanSat[label] > 0.14 && isAchromaticSteel
        ? Math.min(1, ((0.09 - sat[p]) / 0.09) * Math.min(1, (lum[p] - 0.42) / 0.16) * (curv > 0.04 || highPass > 0.03 ? 1.0 : 0.65))
        : 0;
      // On coated iron/yoke parts, convex ridge curvature ONLY exposes bare metal where the pixel actually shows
      // bright, achromatic bare steel (never on intact/faded slate-teal paint, dark charcoal, or warm rusty iron!).
      const bareSteelMask = prior.coated && isAchromaticSteel
        ? Math.min(1, ((0.09 - sat[p]) / 0.09) * Math.min(1, (lum[p] - 0.42) / 0.16))
        : 0;
      const exposedBare = prior.coated ? Math.min(1, Math.max(wear * bareSteelMask, paintedChipCue * 0.92)) : 0;
      const oilPool = prior.oiled && open < 0.65 && lum[p] < 0.22 && sat[p] < 0.24
        ? Math.min(1, (0.65 - open) * 1.8 * ((0.22 - lum[p]) / 0.22))
        : 0;

      // 3. Metallicity (`metalness` B): crisp physical separation — intact coated paint stays strictly dielectric (`0`),
      // while genuine bare chips/worn edges transition cleanly to bare steel; bare metals stay strongly metallic outside deep crevices/oxide.
      let mVal = prior.baseMetal;
      if (mVal < 0) {
        const achromaticSheen = cls === 5 && sat[p] < 0.18 && lum[p] > 0.18 && lum[p] < 0.85 ? 0.62 : 0;
        mVal = achromaticSheen;
      }
      if (!prior.dielectric) {
        if (prior.coated) {
          const tChip = Math.min(1, Math.max(0, (exposedBare - 0.34) / (0.62 - 0.34)));
          const chipMask = tChip * tChip * (3 - 2 * tChip);
          mVal = Math.max(mVal, chipMask * prior.wearMetal);
        } else if (mVal > 0) {
          mVal = Math.min(1, mVal + 0.10 * wear * Math.max(0, 1 - oxide * 2.5));
        }
        const deepCrevice = open < 0.38 && lum[p] < 0.16 ? (0.38 - open) * 1.6 * ((0.16 - lum[p]) / 0.16) : 0;
        const tOxKill = Math.min(1, Math.max(0, (oxide - 0.08) / 0.24));
        const oxKeep = Math.max(0, 1 - Math.min(1, oxide * 1.25)) * (1 - 0.88 * (tOxKill * tOxKill * (3 - 2 * tOxKill)));
        mVal *= oxKeep * Math.max(0.28, 1 - deepCrevice) * (1 - 0.55 * oilPool);
      } else {
        mVal = 0;
      }
      mVal = Math.min(1, Math.max(0, mVal));
      metalness[i + 2] = metalness[i] = metalness[i + 1] = Math.round(255 * mVal);

      // 4. Absolute physical roughness (`roughness` G): calibrated base + matte oxide crust + micro-grain + cavity grime - bare chip/edge burnish.
      // Decouple roughness lift (`oxideRough`) from hair-trigger metallic-gold kill (`oxide`): thin dusty brown tarnish
      // (`warmChroma 0.06–0.22`) stays strictly dielectric without spiking into clipped pure-white roughness blotches,
      // while thick saturated FeOOH ochre rust (`warmChroma >= 0.34`) and copper verdigris rise smoothly to matte ~0.80–0.84.
      const hi0 = Math.max(r0, g0, b0);
      const wc0 = (r0 - b0) / Math.max(0.08, hi0);
      const tRustR = Math.min(1, Math.max(0, (wc0 - 0.19) / (0.37 - 0.19)));
      const oxideRough = prior.copperAlloy ? verdigris[p] : oxide * (tRustR * tRustR * (3 - 2 * tRustR));
      let effBase = prior.baseRough;
      if (exposedBare > 0) effBase -= exposedBare * Math.max(0, effBase - 0.32) * 0.78;
      if (oxideRough > 0) {
        const targetOxRough = prior.copperAlloy ? 0.84 : 0.80;
        effBase += oxideRough * Math.max(0, targetOxRough - effBase);
      }
      const rawDetailRough = (meanVar - 0.03) * 1.8 * roughnessGain * trust[p] * (1 - 0.45 * exposedBare);
      const detailRough = oxideRough > 0.25 ? Math.max(0, Math.min(0.05, rawDetailRough)) : rawDetailRough;
      const cavityRough = oilPool > 0.2
        ? -0.06 * oilPool + 0.05 * (1 - open)
        : 0.10 * (1 - open);
      const wearSmooth = wear * (prior.dielectric ? 0.04 : prior.coated ? 0.05 : 0.09) * Math.max(0, 1 - oxide * 2.5);
      const absRough = Math.min(0.88, Math.max(0.14, effBase + detailRough + cavityRough - wearSmooth));
      roughness[i + 1] = Math.max(18, Math.min(226, Math.round(absRough * 255)));

      // 5. Multi-scale intrinsic groove/relief `height` (preserving POM!) and tactile `refinedNormal`.
      // Crisp high-frequency sand-cast iron pores, pits, and machined grooves (`highPass` + `refinedNormal`),
      // while keeping broad tonal mottling (`medPass`) strongly attenuated on coated iron so paint stains never wrinkle.
      const coatedMedScale = prior.coated ? 0.44 : 0.82;
      const rawHDelta =
        (highPass < 0 ? highPass * 440 : highPass * 290 * (1 - 0.85 * paintedChipCue)) +
        (medPass < 0 ? medPass * 210 : medPass * 145 * (1 - 0.88 * paintedChipCue)) * coatedMedScale;
      const surfaceStep = oxideRough * 16 - paintedChipCue * 10 - wear * 3 + (open - 0.5) * 18;
      height[i] = height[i + 1] = height[i + 2] = Math.max(12, Math.min(244, Math.round(128 + rawHDelta + surfaceStep)));

      const chipAtten = Math.max(0.12, 1 - 0.88 * paintedChipCue);
      const gradScale = (prior.coated ? 3.2 : 4.0) * chipAtten;
      let mnx = -gradX * gradScale, mny = gradY * gradScale;
      const mMag = Math.hypot(mnx, mny);
      if (mMag > 0.55) { mnx *= 0.55 / mMag; mny *= 0.55 / mMag; }
      const mnz = Math.sqrt(Math.max(0.2, 1 - mnx * mnx - mny * mny));
      refinedNormal[i] = Math.round((mnx * 0.5 + 0.5) * 255);
      refinedNormal[i + 1] = Math.round((mny * 0.5 + 0.5) * 255);
      refinedNormal[i + 2] = Math.round((mnz * 0.5 + 0.5) * 255);
    }
  }

  return {
    size,
    layoutHash: uvHash,
    kind: 'intrinsic-pbr',
    height,
    roughness,
    metalness,
    refinedNormal,
    edgeWear,
    roughnessBase: baseRoughness,
    defaultRoughness: baseRoughness,
    roughnessMode: 'absolute',
    bakedPresets: { ...presets },
  };
}

function projectGeometryPrepasses(level: Level, lighting: Engine['clay']['lighting'], size: number) {
  const sw = level.surfaceWeights && level.surfaceWeights.importance.length === level.triangles
    ? level.surfaceWeights
    : surfaceWeights(level, lighting);
  level.surfaceWeights = sw;
  const uv = level.geometry.getAttribute('uv').array;
  return {
    openness: cellWeights(uv, sw.openness, size),
    curvature: cellWeights(uv, sw.curvature, size),
    faceClass: cellWeights(uv, Float32Array.from(sw.faceClass), size),
  };
}

/** Predict or decompose full PBR channels (height/POM, refined normal, roughness, metallic and convex-edge wear). */
export async function makePbr(engine: Engine, opts: Partial<PbrOptions> = {}, onProgress?: (done: number, total: number) => void,
  signal?: AbortSignal, providerOpts?: ProviderOptions): Promise<PbrMaps> {
  const o = { ...DEFAULT_PBR, ...opts };
  const t0 = performance.now();
  const { data, size } = engine.atlas.readBytes([0.5, 0.5, 0.5], Math.min(o.size, engine.atlas.size), true);
  const mask = new Uint8Array(size * size);
  let anyPainted = false;
  for (let p = 0; p < mask.length; p++) { if (data[4 * p + 3]) { mask[p] = 1; anyPainted = true; } data[4 * p + 3] = 255; }
  if (!anyPainted) throw new Error('nothing is painted yet: texture the level first');

  const geom = engine.atlas.texelGeometry(size);
  const uvHash = layoutHash(engine.level.geometry.getAttribute('uv').array);
  const pre = projectGeometryPrepasses(engine.level, engine.clay.lighting, size);
  const intrinsic = estimateIntrinsicPbr(data, mask, geom, uvHash, {
    size,
    labels: engine.level.labels,
    presets: engine.materialPresets,
    partPbr: engine.level.partPbr,
    ...pre,
    baseRoughness: o.baseRoughness,
    roughnessGain: o.roughnessGain,
    wear: o.wear,
  });

  const toksvigStrength = o.toksvig ?? DEFAULT_PBR.toksvig ?? 1;
  const useIntrinsicOnly = o.mode === 'intrinsic' || (o.mode !== 'patina' && (isLocalRoute(providerOpts) || !hasFalAccess(providerOpts)));
  if (useIntrinsicOnly) {
    onProgress?.(1, 1);
    const maps = buildAlignedMaps(intrinsic, geom, engine.level.labels, engine.materialPresets, o.strength, toksvigStrength);
    return { size, ...maps, source: intrinsic, strength: o.strength, toksvigStrength, tiles: 1, cost: 0, seconds: (performance.now() - t0) / 1000 };
  }

  const source = toCanvas(data, size, size);
  const layout = tileLayout(size);
  const { region, sent } = layout;
  // tiles with nothing painted on them aren't worth a call
  const todo = layout.tiles.filter((t) => {
    for (let y = t.y; y < t.y + region; y += 4) for (let x = t.x; x < t.x + region; x += 4) if (mask[y * size + x]) return true;
    return false;
  });
  const results = new Map<(typeof todo)[number], Uint8ClampedArray>();
  let next = 0, done = 0;
  onProgress?.(0, todo.length);
  const worker = async () => {
    while (next < todo.length) {
      const t = todo[next++];
      const c = document.createElement('canvas');
      c.width = c.height = sent;
      const ctx = c.getContext('2d')!;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(source, t.x, t.y, region, region, 0, 0, sent, sent);
      const r = await runMaterial(c.toDataURL('image/jpeg', 0.95), ['height', 'roughness'], o.seed, signal);
      const field = bitmapToRGBA(r.maps.height, region, region);
      const rough = bitmapToRGBA(r.maps.roughness, region, region);
      r.maps.height.close(); r.maps.roughness.close();
      for (let i = 0; i < field.length; i += 4) field[i + 1] = rough[i]; // one coordinate frame and one blend for both fields
      results.set(t, field);
      onProgress?.(++done, todo.length);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(o.parallel, todo.length)) }, worker));
  const raw = new Uint8ClampedArray(size * size * 4);
  for (let i = 0; i < raw.length; i += 4) { raw[i] = 128; raw[i + 1] = 255 * o.baseRoughness; raw[i + 3] = 255; }
  for (const t of todo) blendTile(raw, size, results.get(t)!, region, t, layout.n > 1 ? TILE_OVERLAP : 0);
  const patinaSource = alignedHeightSource(raw, mask, size, uvHash, o.baseRoughness, o.roughnessGain);
  // Fuse PATINA's height + roughness with geometry-conditioned metallic, convex-edge wear and refined micro-normals.
  const sourceMaps: AlignedMapSource = {
    ...patinaSource,
    metalness: intrinsic.metalness,
    refinedNormal: intrinsic.refinedNormal,
    edgeWear: intrinsic.edgeWear,
  };
  const maps = buildAlignedMaps(sourceMaps, geom, engine.level.labels, engine.materialPresets, o.strength, toksvigStrength);
  return { size, ...maps, source: sourceMaps, strength: o.strength, toksvigStrength, tiles: todo.length, cost: (todo.length * sent * sent * MATERIAL_MODEL.price) / 1e6,
    seconds: (performance.now() - t0) / 1000 };
}

export { unpackLinearPbrChannels };
