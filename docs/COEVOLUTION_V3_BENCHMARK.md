# Co-Evolution v3 (MapAnything) — $0 offline A/B benchmark

Measured 2026-11-29 on an Apple M1, 16 GB, macOS, branch `feat/coevolution-v3-mapanything`.
Code `facebookresearch/map-anything@3d10cf7` (mapanything 1.1.4), weights `facebook/map-anything-apache@00f9c24` (Apache-2.0).
Paint and sculpt spend: **$0**.

## Verdict

**v3 depth is much better than v2 depth, but it is not good enough for what v3 was meant to do.**

- MapAnything, conditioned on the exact cameras, is about 4× more accurate than the v2 Depth-Anything fit on pixels it was never shown (median 47–53 mm vs 177–245 mm) and 8–22× more consistent across views (median).
- Its error is still tens of millimetres at the rig's ~20 m stand-off (held-out noise floor 26–45 mm). **The 15 mm Tier 1 / Tier 2 threshold is not resolvable** on either asset: pixel-level precision for "structural" is 4 % (chapel) and 27 % (watermill), about the same as v2.
- So v3 does not route "strictly by measured metric depth". It routes by metric depth only when a proposal clears 3× the run's own noise floor (3 of 8 proposals on the chapel, 4 of 8 on the watermill) and otherwise keeps the v2 normal-residual tier, saying so in `routingEvidence`.
- The Metric POM relief term is switched off automatically on both assets for the same reason; baking it would emboss depth noise.
- The confidence gate is too blunt: on fixtures with **no** hallucinations it still removed 57–59 % of candidate pixels, and it does not catch a fake feature painted on a wall when the depth anchor is on.
- MapAnything did **not** run to completion on MPS on this machine. Every number below is CPU fp32.

`--depth-backend mapanything` is therefore opt-in. Nothing changes for existing runs.

## What the fixture is, and is not

No already-painted `views/` exist on this machine (`public/coevolution*/` is gitignored and was empty), and painting costs money. The benchmark uses a free stand-in with exact ground truth:

- **Blockout** = generation 0 (`chapel v2_gen0`, `watermill gen0`), captured through the production harness (`coevolution-capture.html`) by `capture_views_offline.mjs`, same four-corner rigs as `mv_grid_paint.mjs`.
- **"Painted" target** = a later generation of the same asset (`chapel v2_gen2`, `watermill gen10`) through the same cameras, shaded from its own G-buffers with a world-anchored procedural texture (`make_offline_fixture.py`). Its true geometry is in `*_target_geo_pos.bin`.

It is **not a diffusion paint**: no per-view hallucination, no lighting drift, simpler texture. Numbers here bound geometry recovery; they say nothing about robustness to real Seedream/FLUX output. A real-paint check needs one paid grid.

## 1. Camera round-trip parity (passes)

`coevolution/test_mapanything_camera_math.py` on real captures:

| | chapel | watermill | spec |
|---|---|---|---|
| reprojection, median / max (px) | 0.0014 / 0.0027 | 0.0012 / 0.0026 | < 0.5 |
| depth parity, max (m) | 6.1e-6 | 6.8e-6 | < 1e-4 |
| unprojection round trip, max (m) | 9.1e-5 | 7.9e-5 | — |
| finite-difference normals vs rendered, median dot | 0.9999995 | 0.9999991 | > 0.999 |
| cross-view point-to-plane, worst pair median (mm) | 0.011 | 0.012 | — |

Two things in the handoff spec were wrong and are fixed in code:

- **Half-pixel.** MapAnything builds rays on an integer pixel grid, so the spec's `cx = 0.5·W·(1 − P[0,2])` is half a pixel off. Uncorrected, rays miss by a median **19.7 mm** at scene depth. `to_pixel_centre_origin(K)` fixes it (0.027 mm).
- **World frame.** MapAnything re-expresses input poses relative to view 0; its `pts3d` are not in the Three.js world. v3 keeps only predicted depth and rebuilds 3D with the exact K and cam2world.

## 2. Depth accuracy against ground truth (mm, MAE / median)

| | v2 Depth-Anything-V2-S | v3 pose+depth | v3 pose-only |
|---|---|---|---|
| **chapel** — unchanged walls, pixels withheld from anchor and calibration | 270.9 / 176.6 | 70.8 / 46.6 | 95.5 / 37.1 |
| chapel — unchanged walls, all | 288.9 / 195.1 | 38.1 / 20.0 | 64.0 / 30.1 |
| chapel — all painted pixels vs true depth | 298.9 / 197.9 | 46.9 / 21.5 | 67.4 / 31.6 |
| chapel — overhang pixels vs true depth | 713.6 / 631.3 | 157.8 / 130.9 | 211.3 / 99.7 |
| **watermill** — unchanged walls, withheld pixels | 362.0 / 245.5 | 95.9 / 52.9 | 132.1 / 62.9 |
| watermill — unchanged walls, all | 357.3 / 258.7 | 46.8 / 22.1 | 99.9 / 48.5 |
| watermill — all painted pixels vs true depth | 383.5 / 287.9 | 150.7 / 32.6 | 163.2 / 60.5 |
| watermill — overhang pixels vs true depth | 610.9 / 568.8 | 208.8 / 172.6 | 883.1 / 492.8 |

- "pose+depth" gives the network the blockout depth on 75 % of interior blocks; the other 25 % are withheld from the anchor and from every calibration step.
- **pose-only gets the scale wrong.** Raw depth was 0.536× (chapel) and 0.605× (watermill) of truth even with metric poses supplied: with four views 90° apart the network does not triangulate. v3 fixes this with one global scalar for the whole scene (`globalScaleLockApplied`), not a per-view affine. Without it, pose-only is unusable.
- **The network follows its depth anchor only loosely.** A robust low-frequency lock to the blockout (`--lf-lock-px`) took the chapel's withheld-pixel MAE from 133 → 100 mm and pose-only from 294 → 120 mm; on the watermill pose+depth it did nothing (146 → 145 mm).

## 3. Structural displacement (the thing v3 needed)

Signed displacement along the blockout normal, prediction vs truth, on blockout pixels:

| | v2 | v3 pose+depth | v3 pose-only |
|---|---|---|---|
| chapel — error on truly structural pixels (mm, MAE / median) | 146.8 / 100.4 | 167.4 / 63.7 | 79.7 / 49.5 |
| chapel — pixel is structural at 15 mm: precision / recall / F1 | 0.036 / 0.951 / 0.069 | 0.043 / 0.568 / 0.081 | 0.037 / 0.652 / 0.070 |
| watermill — error on truly structural pixels | 233.9 / 188.8 | 308.9 / 186.5 | 207.1 / 117.0 |
| watermill — precision / recall / F1 | 0.210 / 0.940 / 0.344 | 0.268 / 0.639 / 0.378 | 0.211 / 0.861 / 0.339 |

- No method separates structure from flat wall at 15 mm. v2's high recall is noise: it flags almost everything.
- **pose+depth is worse than pose-only on real structure** (chapel MAE 167 vs 80 mm). The depth anchor tells the network the wall is where the blockout says, which suppresses the very differences v3 is looking for. pose-only is the better conditioning for finding structure inside the silhouette; pose+depth is better for absolute accuracy.
- Why 15 mm is out of reach here: one input pixel covers about 31 mm of wall at this stand-off, and the network's error is roughly 0.2–0.8 % of a 14–24 m depth.

## 4. Cross-view 3D consistency (target met)

Same physical point seen in two views (ground-truth correspondences), 3D disagreement in mm:

| | v2 | v3 pose+depth | v3 pose-only |
|---|---|---|---|
| chapel, MAE / median | 551.3 / 333.2 | 46.4 / 25.2 | 58.7 / 39.7 |
| watermill, MAE / median | 642.0 / 644.7 | 98.7 / 29.5 | 125.7 / 55.4 |

Median agreement is 13× (chapel) and 22× (watermill) tighter with pose+depth, 8× and 12× with pose-only. Target was 2–3×.

## 5. Single-view hallucination test (partly fails)

Two fake features painted into view `v0-se` only: a shaded box on a flat wall (inside the silhouette) and a sign sticking into the sky (outside).

| chapel | mean conf in artifact | same pixels, clean run | genuine structure | drop vs genuine |
|---|---|---|---|---|
| pose+depth, inside | 0.811 | 0.840 | 0.662 | **−22.5 %** (not suppressed) |
| pose+depth, outside | 0.005 | 0.000 | 0.155 | 96.8 % |
| pose-only, inside | 0.145 | 0.718 | 0.577 | 74.9 % |
| pose-only, outside | 0.014 | 0.000 | 0.184 | 92.4 % |

- The ≥ 80 % target is met only for the artifact outside the silhouette.
- With the depth anchor on, the fake box barely moves the depth (27.6 mm vs 11.0 mm clean), so there is nothing for a multi-view check to reject and its confidence stays high. It stays below the noise-aware threshold (102 mm), so it is not routed as metric structure.
- Without the anchor the network hallucinates a 600 mm offset there, and the other views contradict it (0.145).
- **Genuine overhangs score only 0.16–0.18**, below the 0.5 gate, because most overhang pixels are seen by one view and get the single-view prior (0.25). The gate cannot tell a real one-view overhang from a painted one.
- At proposal level the test is inconclusive: neither v2 nor v3 turned either artifact into a top-8 proposal.
- `suppressedHallucinationPct` was 59.3 % (chapel) and 57.5 % (watermill) on fixtures that contain no hallucinations. That is a false-suppression rate, not a win.

`mapanything_conf` is v3's own exact-calibration, occlusion-aware consistency score. MapAnything's built-in multi-view confidence counts every occluded view as an outlier and returned 0 everywhere in the first pose-only run; it is saved as `*_conf_native.npy` for comparison.

## 6. Visual hull (improves, still coarse)

88³ voxels, excess volume outside the blockout. Reference = the true painted geometry through the same carving.

| overhang voxels | truth | v2 silhouette | v3 depth-fused |
|---|---|---|---|
| chapel | 7,804 | 134,320 (17.2×) | 44,572 (5.7×) |
| watermill | 10,049 | 209,063 (20.8×) | 44,147 (4.4×) |

- Depth carving removes about two thirds to four fifths of the false volume and yields 6 separate clusters (v2: 1 on the chapel, 3 on the watermill), but is still 4–6× too large.
- Recesses: truth has none at this grid's 17–19 cm tolerance; v3 reported 198 (chapel) and 564 (watermill) voxels. Those are false positives. Recesses shallower than `minResolvableRecessM` cannot be found at 88³.

## 7. Baking and Metric POM

| | chapel v2 → v3 | watermill v2 → v3 |
|---|---|---|
| overlap RGB disagreement on texels seen by ≥ 2 views, RMS, ungated → confidence-gated (same v3 run) | 0.0465 → 0.0440 | 0.0564 → 0.0514 |
| same as PSNR (dB) | 26.65 → 27.12 | 24.97 → 25.78 |
| RGB step across MRF seams after stitching | 0.199 → 0.107 | 0.220 → 0.118 |
| MRF seam edges | 4,148 → 10,977 | 5,704 → 17,047 |
| painted texels (%) | 84.2 → 85.3 | 82.8 → 84.1 |
| height step across seams / inside a chart (mm), v3 | 0.086 / 0.017 | 0.091 / 0.016 |

- Gating by confidence improves overlap agreement by 0.5–0.8 dB and roughly halves the colour step at seams, **but creates 2.6–3× more seams**, because the confidence map is patchy and breaks up the per-view regions.
- `height.png` is now 16-bit with `heightScaleM` / `heightBiasM` in `bake.manifest.json`, and normals come from the true physical slope. Mesh vertices are never displaced.
- The multi-view relief term was **skipped on both assets** (`multiViewReliefBaked: false`): the noise floor (34 / 40 mm) is larger than the ≤ 20 mm relief it would bake. The shipped height is 0x8007 SDF relief plus ≤ 0.8 mm luminance grain (range about 1.5 mm; the gen-0 blockouts have no 0x8007 details).

## 8. Apple Silicon performance

Four views at 518 px, CPU fp32, checkpoint memory-mapped:

| | inference (s) | load (s) | peak footprint (MB) |
|---|---|---|---|
| chapel pose+depth / pose-only | 165 / 149 | 25 / 13 | 2,470 / 2,455 |
| chapel + artifact, pose+depth / pose-only | 146 / 119 | 12 / 11 | 2,464 / 2,358 |
| watermill pose+depth / pose-only | 131 / 243 | 10 / 9 | 2,435 / 2,443 |
| pose-free, 4 photos | 444 | — | 2,330 |

- Well under 16 GB, but 2–4 minutes per scene, not seconds. The machine was under memory pressure from other applications throughout (5–13 GB of swap in use), which also slows the CPU path.
- **MPS did not complete.** With fp32 weights on MPS the process reached 9.5 GB and thrashed swap; it was stopped after four minutes with no result. `--device auto` now measures reclaimable RAM and picked CPU (4.3 GB reclaimable, 9 GB required). Whether any op needs a CPU fallback on MPS is unknown; `mpsCpuFallbackOps` is empty because MPS never finished a run.
- A first attempt before the memory-lean loader grew to 12 GB and pushed swap to 15 GB before it was killed. The loader now skips the random init and maps the checkpoint, and a watchdog aborts the run above `--max-ram-gb` or below `--min-free-disk-gb`.

## 9. Pose-free mode (runs, not accurate on this rig)

Smoke test on the four chapel tiles as uncalibrated photos: relative rotation errors 6.3°, 16.4°, 52.7°; recovered FoV 56° (true 44°); baselines 0.60–0.82× of truth after the known-width scale. The mode works end to end, but four views 90° apart do not overlap enough for it. It was not tested on real overlapping photos.

## 10. Backward compatibility

- With no MapAnything maps present, the patched `discover_proposals.py`, `visual_hull_3d.py` and `bake_v2_mrf_poisson.py` produce **byte-identical** output to the pre-v3 scripts (10 of 10 files: both JSONs, three sheets, albedo/height/normal/orm, manifest).
- `mv_grid_paint.mjs` without `--depth-backend` runs the same DepthPro2 command as before. That default path, and the full `run_coevolution_v2.mjs` / `run_coevolution_v3.mjs --allow-paid-paint` loops, were **not executed**: they call the paid painter. Note the working tree's default backend is `depthpro2`, not Depth-Anything; `depthanything` is available as an explicit backend.
- `vitest` (284 tests, none touch files v3 changed except the Observatory template): `test/ui-sdk.test.ts` fails every run because Playwright wants Chromium build 1248 and only 1208 is installed. One `test/critic.test.ts` case failed in two of three full runs made while inference was loading the machine and passes on its own (3 of 3, twice); it was not investigated further. Everything else passes (279–280). `capture_views_offline.mjs` falls back to the installed Chromium; `mv_grid_paint.mjs` will hit the same Playwright error on this machine.
- `pytest coevolution/test_mapanything_camera_math.py coevolution/test_mapanything_pipeline.py`: 10 passed.

## What would change the verdict

1. **Closer cameras.** Error scales with depth. Per-proposal zoom captures at 2–4 m would put the noise floor near 5–15 mm; that is the cheapest experiment and needs no paint if run on this fixture.
2. **More, overlapping views.** Four corners 90° apart give the network almost nothing to triangulate (pose-only scale error, 21–29 % of valid pixels seen by one view only).
3. **One real paint grid** (about $0.04) to check that these numbers survive diffusion texture.
4. **MPS** on a machine with ≥ 9 GB free, or fp16 weights on MPS (untested).

## Reproduce

```bash
coevolution/setup_mapanything_env.sh
node coevolution/capture_views_offline.mjs --glb <gen0.glb> --target-glb <later.glb> --out-dir public/coevolution-v3-fixture/chapel/gen0/views --rig chapel
python3 coevolution/make_offline_fixture.py --views-dir public/coevolution-v3-fixture/chapel/gen0/views
python3 coevolution/test_mapanything_camera_math.py --views-dir public/coevolution-v3-fixture/chapel/gen0/views
node coevolution/run_coevolution_v3.mjs --offline-views public/coevolution-v3-fixture/chapel/gen0/views --glb <gen0.glb>
python3 coevolution/benchmark_v3.py eval --fixture public/coevolution-v3-fixture/chapel
```

`--reuse-raw` re-runs post-processing on the cached network output in seconds.
