import { describe, expect, it } from 'vitest';
import { applyToksvigRoughness, buildAlignedMaps, type AlignedMapSource } from '../src/core/aligned-maps';
import { classifyMaterialPrior, estimateIntrinsicPbr } from '../src/core/pbr';

const S = 32;
const px = (x: number, y: number) => 4 * (y * S + x);

function makeFlatGeom(partOf: (x: number, y: number) => number, step = 0.002) {
  const pos = new Float32Array(S * S * 4);
  const nrm = new Float32Array(S * S * 4);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const i = px(x, y);
      pos.set([x * step, -y * step, 0, partOf(x, y) + 1], i);
      nrm.set([0, 0, 1, 1], i);
    }
  }
  return { pos, nrm };
}

describe('Material-Aware Intrinsic PBR & Baked Toksvig Roughness (#6)', () => {
  it('classifies alloys, painted metals, elastomers, glazed dials, and authored glTF priors accurately', () => {
    const bronze = classifyMaterialPrior('gunmetal bronze trim', { 'gunmetal bronze trim': 'metal' }, 0.88);
    expect(bronze.copperAlloy).toBe(true);
    expect(bronze.baseMetal).toBeGreaterThan(0.8);
    expect(bronze.baseRough).toBeGreaterThanOrEqual(0.42);

    const copper = classifyMaterialPrior('oxidized copper siphon', { 'oxidized copper siphon': 'metal' }, 0.88);
    expect(copper.copperAlloy).toBe(true);
    expect(copper.baseRough).toBeGreaterThanOrEqual(0.48);

    const painted = classifyMaterialPrior('painted iron body', { 'painted iron body': 'painted-metal' }, 0.88);
    expect(painted.coated).toBe(true);
    expect(painted.baseMetal).toBeLessThan(0.1);
    expect(painted.baseRough).toBeGreaterThanOrEqual(0.52);

    const gasket = classifyMaterialPrior('oily rubber gasket', {}, 0.88);
    expect(gasket.dielectric).toBe(true);
    expect(gasket.baseMetal).toBe(0);
    expect(gasket.oiled).toBe(true);
    expect(gasket.baseRough).toBeGreaterThanOrEqual(0.48);
    expect(gasket.baseRough).toBeLessThan(0.62);

    const dial = classifyMaterialPrior('enamel gauge dial', {}, 0.88);
    expect(dial.dielectric).toBe(true);
    expect(dial.baseMetal).toBe(0);
    expect(dial.materialClass).toBe('glazed');

    const gltfAuthored = classifyMaterialPrior('part 04', {}, 0.88, { roughness: 0.72, metalness: 0.0, authored: true });
    expect(gltfAuthored.materialClass).toBe('authored');
    expect(gltfAuthored.dielectric).toBe(true);
    expect(gltfAuthored.baseRough).toBeCloseTo(0.72, 2);
  });

  it('prevents preset roughness collapse on weathered bronze/painted iron, detects verdigris & chipped paint, and keeps rubber dielectric', () => {
    // 3 horizontal bands:
    //  part 0 (y = 0..10):  'painted iron body' (slate-teal paint + bright neutral steel scratch at x=16..18, y=5)
    //  part 1 (y = 11..21): 'gunmetal bronze trim' (warm bronze + turquoise verdigris patch at x=16..19, y=16)
    //  part 2 (y = 22..31): 'oily rubber gasket' (dark grey elastomer under faceClass=5 hard-surface!)
    const labels = ['painted iron body', 'gunmetal bronze trim', 'oily rubber gasket'];
    const presets = { 'painted iron body': 'painted-metal', 'gunmetal bronze trim': 'metal' } as const;
    const geom = makeFlatGeom((_x, y) => (y <= 10 ? 0 : y <= 21 ? 1 : 2));
    const albedo = new Uint8ClampedArray(S * S * 4);
    const mask = new Uint8Array(S * S).fill(1);
    const open = new Float32Array(S * S).fill(0.85);
    const curv = new Float32Array(S * S);
    const faceClass = new Float32Array(S * S).fill(5); // hard-surface everywhere

    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        const i = px(x, y);
        if (y <= 10) {
          albedo.set([58, 92, 98, 255], i); // deep slate-teal industrial paint
          if (y >= 4 && y <= 6 && x >= 15 && x <= 18) {
            albedo.set([168, 170, 172, 255], i); // bright bare-steel paint chip patch
            curv[y * S + x] = 0.2;
          }
        } else if (y <= 21) {
          albedo.set([142, 114, 72, 255], i); // tarnished antique bronze
          if (y >= 15 && y <= 17 && x >= 15 && x <= 18) {
            albedo.set([68, 152, 138, 255], i); // powdery turquoise copper verdigris
          }
        } else {
          albedo.set([64, 66, 68, 255], i); // dark grey oily rubber gasket
        }
      }
    }

    const src = estimateIntrinsicPbr(albedo, mask, geom, 'valve-fixture', {
      size: S,
      labels,
      presets,
      openness: open,
      curvature: curv,
      faceClass,
    });
    const built = buildAlignedMaps(src, geom, labels, presets, 1, 1);

    const tealPaint = px(8, 5);
    const steelChip = px(16, 5);
    const cleanBronze = px(8, 16);
    const verdigrisPx = px(16, 16);
    const rubberPx = px(16, 26);

    // 1. No roughness collapse: painted cast iron stays satin-matte (~0.52-0.68), antique bronze stays satin (~0.40-0.58)
    expect(built.orm[tealPaint + 1] / 255).toBeGreaterThan(0.48);
    expect(built.orm[tealPaint + 1] / 255).toBeLessThan(0.72);
    expect(built.orm[tealPaint + 2]).toBeLessThan(30); // intact paint is non-metallic

    expect(built.orm[cleanBronze + 1] / 255).toBeGreaterThan(0.38);
    expect(built.orm[cleanBronze + 1] / 255).toBeLessThan(0.60);
    expect(built.orm[cleanBronze + 2]).toBeGreaterThan(200); // clean bronze is strongly metallic

    // 2. Chipped-paint bare-metal scrape on painted iron exposes metallic steel and smooths roughness!
    expect(built.orm[steelChip + 2]).toBeGreaterThan(120);
    expect(built.orm[steelChip + 1]).toBeLessThan(built.orm[tealPaint + 1]);

    // 3. Powdery turquoise verdigris on bronze becomes matte dielectric (while slate-teal paint was NOT hit by verdigris)
    expect(built.orm[verdigrisPx + 2]).toBeLessThan(40);
    expect(built.orm[verdigrisPx + 1] / 255).toBeGreaterThan(0.78);

    // 4. Oily rubber gasket stays strictly dielectric (metalness = 0) even with faceClass=5 hard-surface!
    expect(built.orm[rubberPx + 2]).toBe(0);
    expect(built.orm[rubberPx + 1] / 255).toBeGreaterThan(0.45);

    // 5. Reassigning preset deterministically re-centers roughness & kills metalness when changed to limestone
    const switched = buildAlignedMaps(src, geom, labels, { ...presets, 'gunmetal bronze trim': 'limestone' }, 1, 1);
    expect(switched.orm[cleanBronze + 2]).toBe(0);
    expect(switched.orm[cleanBronze + 1] / 255).toBeGreaterThan(0.74);
  });

  it('bakes Toksvig GGX normal-variance roughness lift on bumpy/grooved normals while leaving flat regions bit-exact', () => {
    const geom = makeFlatGeom(() => 0);
    const normal = new Uint8ClampedArray(S * S * 4);
    const orm = new Uint8ClampedArray(S * S * 4);

    // Left half (`x < 16`): perfectly flat tangent normal (0, 0, 1).
    // Right half (`x >= 16`): high-frequency alternating ±22° bumpy micro-facets (sand-cast / pitted relief).
    const tilt = Math.sin((22 * Math.PI) / 180);
    const nz = Math.cos((22 * Math.PI) / 180);
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        const i = px(x, y);
        orm.set([255, Math.round(0.30 * 255), 220, 255], i); // smooth metal baseline r=0.30
        if (x < 16) {
          normal.set([128, 128, 255, 255], i);
        } else {
          const sign = (x + y) % 2 === 0 ? 1 : -1;
          normal.set([
            Math.round((sign * tilt * 0.5 + 0.5) * 255),
            Math.round((-sign * tilt * 0.5 + 0.5) * 255),
            Math.round((nz * 0.5 + 0.5) * 255),
            255,
          ], i);
        }
      }
    }

    const stats = applyToksvigRoughness(normal, orm, geom, S, { strength: 1 });
    expect(stats.applied).toBe(true);
    expect(stats.pixelsLifted).toBeGreaterThan(200);
    expect(stats.meanRoughnessDelta).toBeGreaterThan(0.05);

    // Flat left region stays bit-exact at r = 0.30 (77/255)!
    expect(orm[px(6, 16) + 1]).toBe(Math.round(0.30 * 255));
    // Bumpy right region gets substantial physically anti-aliased GGX roughness lift (0.30 -> >0.50)!
    expect(orm[px(24, 16) + 1] / 255).toBeGreaterThan(0.50);

    // Turning Toksvig off (`toksvig = 0`) skips roughness modification cleanly in buildAlignedMaps.
    // Use 2-texel ridges so central differences (`h[x+1] - h[x-1]`) resolve alternating slopes rather than aliasing at Nyquist.
    const height = new Uint8ClampedArray(S * S * 4);
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        const v = (Math.floor(x / 2) + Math.floor(y / 2)) % 2 === 0 ? 230 : 25;
        height.set([v, v, v, 255], px(x, y));
      }
    }
    const src: AlignedMapSource = { size: S, layoutHash: 'toksvig-check', kind: 'dedicated-height', height, roughnessBase: 0.30 };
    const withAA = buildAlignedMaps(src, geom, ['metal flange'], { 'metal flange': 'metal' }, 1.2, 1);
    const noAA = buildAlignedMaps(src, geom, ['metal flange'], { 'metal flange': 'metal' }, 1.2, 0);
    expect(withAA.toksvig.applied).toBe(true);
    expect(noAA.toksvig.applied).toBe(false);
    expect(withAA.orm[px(16, 16) + 1]).toBeGreaterThan(noAA.orm[px(16, 16) + 1] + 15);
  });

  it('keeps warm copper/bronze metallic without false iron-rust classification while converting verdigris to dielectric matte', () => {
    const geom = makeFlatGeom(() => 0);
    const albedo = new Uint8ClampedArray(S * S * 4);
    const mask = new Uint8Array(S * S).fill(1);
    const open = new Float32Array(S * S).fill(0.85);
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        const i = px(x, y);
        // Left half: warm reddish oxidized copper; right half: turquoise copper-carbonate verdigris crust.
        albedo.set(x < 16 ? [176, 108, 62, 255] : [76, 158, 142, 255], i);
      }
    }
    const labels = ['oxidized copper siphon'];
    const presets = { 'oxidized copper siphon': 'metal' } as const;
    const src = estimateIntrinsicPbr(albedo, mask, geom, 'copper-fixture', { size: S, labels, presets, openness: open });
    const built = buildAlignedMaps(src, geom, labels, presets, 1, 1);

    const rawCopper = px(6, 16);
    const patina = px(24, 16);
    expect(built.orm[rawCopper + 2]).toBeGreaterThan(190);
    expect(built.orm[rawCopper + 1] / 255).toBeGreaterThan(0.45);
    expect(built.orm[rawCopper + 1] / 255).toBeLessThan(0.62);
    expect(built.orm[patina + 2]).toBeLessThan(40);
    expect(built.orm[patina + 1] / 255).toBeGreaterThan(0.80);
  });

  it('kills metallic gold specular on yellow-ochre and warm-tan FeOOH rust over steel and keeps intact teal paint ridges dielectric', () => {
    const geom = makeFlatGeom((_x, y) => (y < 10 ? 0 : y < 21 ? 1 : 2));
    const albedo = new Uint8ClampedArray(S * S * 4);
    const mask = new Uint8Array(S * S).fill(1);
    const open = new Float32Array(S * S).fill(0.85);
    const curv = new Float32Array(S * S).fill(0.85); // high convex ridge curvature everywhere
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        const i = px(x, y);
        if (y < 10) {
          // Row 0 (`machined steel bolts`): clean pewter steel | subtle warm-tan rust | yellow-ochre rust
          albedo.set(x < 10 ? [142, 144, 146, 255] : x < 21 ? [128, 116, 111, 255] : [108, 92, 68, 255], i);
        } else if (y < 21) {
          // Row 1 (`weathered iron yoke`): warm brown-tan oxidized yoke ridge
          albedo.set(x < 16 ? [114, 110, 103, 255] : [108, 92, 68, 255], i);
        } else {
          // Row 2 (`painted iron body`): intact deep slate-teal paint on a sharp convex ridge
          albedo.set([58, 92, 98, 255], i);
        }
      }
    }
    const labels = ['machined steel bolts', 'weathered iron yoke', 'painted iron body'];
    const presets = { 'machined steel bolts': 'metal', 'weathered iron yoke': 'painted-metal', 'painted iron body': 'painted-metal' } as const;
    const src = estimateIntrinsicPbr(albedo, mask, geom, 'ochre-rust-fixture', {
      size: S, labels, presets, openness: open, curvature: curv,
    });
    const built = buildAlignedMaps(src, geom, labels, presets, 1, 1);

    const cleanSteel = px(4, 5);
    const tanRustSteel = px(15, 5);
    const ochreSteel = px(26, 5);
    const tanYokeRidge = px(8, 15);
    const ochreYokeRidge = px(24, 15);
    const intactTealRidge = px(16, 26);

    expect(built.orm[cleanSteel + 2]).toBeGreaterThan(205);    // clean steel stays strongly metallic
    expect(built.orm[tanRustSteel + 2]).toBeLessThan(85);      // subtle warm-tan oxide on flange steel drops metalness sharply
    expect(built.orm[ochreSteel + 2]).toBeLessThan(15);        // yellow-ochre rust drops to strictly dielectric
    expect(built.orm[ochreSteel + 1] / 255).toBeGreaterThan(0.78);
    expect(built.orm[tanYokeRidge + 2]).toBeLessThan(15);      // warm oxidized yoke strut stays non-metallic
    expect(built.orm[ochreYokeRidge + 2]).toBeLessThan(15);    // rusty yoke ridge stays non-metallic
    expect(built.orm[ochreYokeRidge + 1] / 255).toBeLessThan(0.92); // matte rust never spikes to chalky pure-white 0.98!
    expect(built.orm[intactTealRidge + 2]).toBe(0);            // intact painted teal rib never turns metallic from curvature alone!
  });

  it('applies geometric Toksvig AA across continuous 3D grooves/bevels while rejecting UV-island seam jumps', () => {
    const geom = makeFlatGeom(() => 0, 0.002);
    const normal = new Uint8ClampedArray(S * S * 4);
    const orm = new Uint8ClampedArray(S * S * 4);
    for (let i = 0; i < S * S * 4; i += 4) {
      normal.set([128, 128, 255, 255], i);
      orm.set([255, Math.round(0.30 * 255), 220, 255], i);
    }

    // Continuous 3D machined V-groove ridge along x = 8..10 (adjacent 3D positions, alternating ±32° geometric normals)
    const ang = (32 * Math.PI) / 180;
    for (let y = 0; y < S; y++) {
      geom.nrm.set([Math.sin(ang), 0, Math.cos(ang), 1], px(8, y));
      geom.nrm.set([-Math.sin(ang), 0, Math.cos(ang), 1], px(9, y));
      geom.nrm.set([Math.sin(ang), 0, Math.cos(ang), 1], px(10, y));

      // Discontinuous UV-island jump at x = 22 | x = 23 (positions jump by 1.5 m across the object, normals flip 60°)
      for (let x = 23; x < S; x++) {
        const i = px(x, y);
        geom.pos[i] += 1.5;
        geom.nrm.set([Math.sin((60 * Math.PI) / 180), 0, Math.cos((60 * Math.PI) / 180), 1], i);
      }
    }

    applyToksvigRoughness(normal, orm, geom, S, { strength: 1 });
    // Continuous 3D groove lifts roughness cleanly to prevent specular aliasing
    expect(orm[px(9, 16) + 1] / 255).toBeGreaterThan(0.42);
    // Discontinuous UV-island seam jump stays bit-exact (no false roughness stripe along UV borders!)
    expect(orm[px(22, 16) + 1]).toBe(Math.round(0.30 * 255));
    expect(orm[px(23, 16) + 1]).toBe(Math.round(0.30 * 255));
  });

  it('keeps intact curved painted cast iron strictly dielectric (metalness = 0) while preserving crisp tactile height/normal relief', () => {
    const geom = makeFlatGeom(() => 0, 0.001);
    const albedo = new Uint8ClampedArray(S * S * 4);
    const mask = new Uint8Array(S * S).fill(1);
    const open = new Float32Array(S * S).fill(0.9);
    const curv = new Float32Array(S * S).fill(0.32); // gentle curved painted cast-iron cylinder

    // Sand-cast paint micro-grain (subtle ±12/255 mottled pits) over deep slate-teal paint
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        const i = px(x, y);
        const grit = ((x * 7 + y * 13) % 5) * 4 - 8;
        albedo.set([56 + grit, 88 + grit, 92 + grit, 255], i);
      }
    }
    const labels = ['painted iron body'];
    const presets = { 'painted iron body': 'painted-metal' } as const;
    const src = estimateIntrinsicPbr(albedo, mask, geom, 'painted-curve-fixture', {
      size: S, labels, presets, openness: open, curvature: curv,
    });
    const built = buildAlignedMaps(src, geom, labels, presets, 1.15, 1);

    // Intact curved paint stays strictly dielectric (zero parasitic mid-grey metallic haze!)
    let maxMet = 0;
    let heightDeltaMax = 0;
    let normalDeltaMax = 0;
    for (let y = 4; y < S - 4; y++) {
      for (let x = 4; x < S - 4; x++) {
        const i = px(x, y);
        if (built.orm[i + 2] > maxMet) maxMet = built.orm[i + 2];
        heightDeltaMax = Math.max(heightDeltaMax, Math.abs(src.height![i] - 128));
        normalDeltaMax = Math.max(normalDeltaMax, Math.abs(built.normal[i] - 128), Math.abs(built.normal[i + 1] - 128));
      }
    }
    expect(maxMet).toBe(0);
    expect(heightDeltaMax).toBeGreaterThan(6);
    expect(normalDeltaMax).toBeGreaterThan(6);
  });
});
