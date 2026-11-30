# Co-Evolution v3 (MapAnything) — $0 offline A/B benchmark

Measured 2026-11-29 on an Apple M1, 16 GB, macOS, branch `feat/coevolution-v3-mapanything`.
Code `facebookresearch/map-anything@3d10cf7` (mapanything 1.1.4), weights `facebook/map-anything-apache@00f9c24` (Apache-2.0).
Sections 1–10: $0 (synthetic fixture). Sections 11–16 (follow-up, same day): close-range captures and MPS ($0), plus real paid paint, a paint-model bake-off and a full paid loop; spend in §16.

## Verdict

**v3 depth is much better than v2 depth, but it is not good enough for what v3 was meant to do.**

- MapAnything, conditioned on the exact cameras, is about 4× more accurate than the v2 Depth-Anything fit on pixels it was never shown (median 47–53 mm vs 177–245 mm) and 8–22× more consistent across views (median).
- Its error is still tens of millimetres at the rig's ~20 m stand-off (held-out noise floor 26–45 mm). **The 15 mm Tier 1 / Tier 2 threshold is not resolvable** on either asset: pixel-level precision for "structural" is 4 % (chapel) and 27 % (watermill), about the same as v2.
- So v3 does not route "strictly by measured metric depth". It routes by metric depth only when a proposal clears 3× the run's own noise floor (3 of 8 proposals on the chapel, 4 of 8 on the watermill) and otherwise keeps the v2 normal-residual tier, saying so in `routingEvidence`.
- The Metric POM relief term is switched off automatically on both assets for the same reason; baking it would emboss depth noise.
- The confidence gate is too blunt: on fixtures with **no** hallucinations it still removed 57–59 % of candidate pixels, and it does not catch a fake feature painted on a wall when the depth anchor is on.
- MapAnything gives correct results on CPU only. On MPS, all-float16 runs about 4× faster but returns a wrong metric scale; the correct variants need more RAM than this machine has free (§12). Every accuracy number is CPU fp32.
- **Follow-up (§11–§16):** close-range capture, the cheapest lever, cuts the noise floor about 3× but still does not resolve 15 mm, and 56 mm quoins stay invisible. On a real Seedream paint the noise floor is 103 mm. The verdict stands.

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

---

# Follow-up experiments (2026-11-29, later the same day)

## 11. Close-range captures: the cheapest lever ($0), does not change the verdict

`make_closeup_rigs.py` placed a 2×2 convergent rig (0.9 m × 0.6 m baseline) **3 m** in front of each of the three largest truly displaced features of the chapel fixture; `capture_views_offline.mjs --rig-json` captured them through the production harness. Camera parity passes on all three rigs. The low-frequency calibration radius is now physical (0.5 m on the surface, `--lf-lock-m`); a fixed 16 px radius is 0.5 m at 20 m but only 7 cm at 3 m, where it erased real features.

| feature (true offset) | method | withheld-pixel error, median (mm) | error vs truth, median (mm) | error on structural pixels, median (mm) | structural F1 at 15 mm | cross-view, median (mm) |
|---|---|---|---|---|---|---|
| T01 porch canopy (572 mm) | v2 Depth-Anything | 158.5 | 172.1 | 239.4 | 0.29 | 184.0 |
| | v3 pose+depth | 11.7 | 9.9 | 626.3 | 0.34 | 8.6 |
| | v3 pose-only | 8.6 | 12.0 | 150.9 | 0.53 | 10.0 |
| T02 quoins (57 mm) | v2 | 36.0 | 41.1 | 41.8 | 0.28 | 53.1 |
| | v3 pose+depth | 12.1 | 14.0 | 57.7 | 0.13 | 7.0 |
| | v3 pose-only | 10.0 | 12.3 | 59.3 | 0.20 | 7.3 |
| T03 quoins (57 mm) | v2 | 57.5 | 57.7 | 53.3 | 0.25 | 57.2 |
| | v3 pose+depth | 13.5 | 12.3 | 55.6 | 0.13 | 6.4 |
| | v3 pose-only | 11.6 | 13.8 | 47.4 | 0.19 | 10.2 |

- **The noise floor drops about 3×**, from 26–45 mm at 20 m to 9.7–12.6 mm at 3 m. Cross-view agreement reaches 6–10 mm. That still puts the resolvable threshold (3× noise) at 29–38 mm, so **15 mm is still not resolvable** (`structuralResolvable: false` on all six runs).
- **5.6 cm quoins are not recovered at all**: the error on their pixels (47–59 mm) equals their height, i.e. MapAnything predicts the wall as flat there. v2 is no better.
- **The large canopy is partly recovered by pose-only** (F1 0.53, error 151 of 572 mm). **pose+depth flattens it completely** (error 626 mm): the blockout depth anchor overrides the image. Inside the silhouette, pose-only is the right conditioning for finding structure.
- On this synthetic texture (soft overcast shading, no cast shadows), real paint may give stronger cues. That is untested, because real paint at 3 m would need a close-range paint call per feature.

## 12. MPS on this machine: runs, but only in a configuration that gives wrong results

| configuration | result |
|---|---|
| float32 weights on MPS | reached 9.5 GB and thrashed swap; stopped after 4 min (first session) |
| float16 weights, PyTorch 2.8 and 2.15 (before fixes) | `Index put requires the source and destination dtypes match` |
| float16 weights after the dtype fixes | Metal **aborts the process**: `MPSNDArrayMatrixMultiplication ... Destination NDArray and Accumulator NDArray cannot have different datatype`, same on PyTorch 2.15, so it is not fixed upstream yet |
| + per-layer input cast to weight dtype (`fp16` / `fp16-pure`) | **runs: 31–37 s vs 141 s on CPU, peak 6.7–7.5 GB**, but raw depth is 0.46× the CPU result, half the validity mask differs and predicted poses drift 20°: unusable |
| float16 image encoder only, rest float32 (`fp16-encoder`) | needs more than 11.7 GB; aborted by the watchdog |

- **Root cause of the abort**, found by tracing module inputs: the camera-translation encoder receives float32 input on a float16 layer, and Metal aborts on that mixed matmul instead of raising. `local_mapanything.py` now casts each weighted layer's inputs to its weight dtype when weights are half.
- **Defaults are unchanged and correct:** `--precision auto` is float32, and `--device auto` picks MPS only with 10 GB of reclaimable RAM (3.1 GB here, so CPU). The float16 modes are documented as experimental in `--help`.
- **Untested:** float32 or `fp16-encoder` on MPS with about 12 GB free, e.g. with other apps closed or on a 32 GB Mac.

## 13. One real paint grid through v3 (paid)

Seedream 5.5 painted the chapel gen-0 grid through the unchanged production path (`mv_grid_paint.mjs --depth-backend mapanything`, $0.043 + $0.0008 view gate). Then `run_coevolution_v3.mjs --offline-views` ran on it:

| | synthetic target (§2–§7) | real Seedream paint |
|---|---|---|
| depth noise floor (held-out, mm) | 34 | **103** |
| withheld-pixel MAE vs blockout (mm) | 100 | 238 |
| candidate pixels suppressed by the confidence gate | 59 % | 78 % |
| proposals routed by metric depth | 3 of 8 | **0 of 7** (resolvable threshold 308 mm) |
| multi-view relief baked into POM | no | no |
| overlap PSNR, ungated → gated (dB) | 26.7 → 27.1 | 17.7 → 18.4 |

- **Real paint triples the noise floor.** Part of it is real (the paint adds a porch, a different tower top and bells, so "vs blockout" is not pure error); there is no ground truth to separate the two.
- **Either way, nothing a real paint changes is measurable** at the four-corner rig.
- The bake still gains about 0.7 dB from confidence gating.

## 14. Paint-model bake-off (paid, one call per model)

`paint_model_bench.mjs` sent the same 2×2 conditioning grid and the same production prompt to eight image models on OpenRouter. `score_paint_registration.py` then scored registration independently of the backdrop:

- **edge ≤ 3 px**: the share of the blockout silhouette with a painted edge within 3 px.
- **robust IoU**: silhouette overlap against a backdrop modelled as a smooth gradient.

Quality and admission come from the existing view gate (bison-1).

| model | edge ≤ 3 px (worst tile) | robust IoU | pipeline IoU | quality (1–5) | admitted | cost |
|---|---|---|---|---|---|---|
| google/gemini-3-pro-image | **0.947** (0.912) | **0.891** | 0.919 | 3.44 | 2/4 | $0.141 |
| bytedance-seed/seedream-5-0-pro | 0.885 (0.832) | 0.741 | 0.641 | 3.59 | 3/4 | $0.090 |
| google/gemini-nano-banana-2.1 | 0.882 (0.824) | 0.818 | 0.794 | 3.56 | 3/4 | $0.063 |
| black-forest-labs/flux-3-image | 0.880 (0.739) | 0.732 | 0.473 | 3.57 | 3/4 | $0.048 |
| bytedance-seed/seedream-5-5 (current default) | 0.870 (0.804) | 0.678 | 0.398 | **3.60** | **4/4** | $0.043 |
| black-forest-labs/flux-3-image-klein | 0.859 (0.778) | 0.665 | 0.520 | 3.41 | 3/4 | **$0.014** |
| openai/gpt-image-2.6-flare | 0.747 (0.613) | 0.842 | 0.833 | 3.53 | 4/4 | $0.188 |
| qwen/qwen-image-3 | 0.445 (0.284) | 0.580 | 0.522 | 3.08 | 2/4 | $0.033 |

- **Lowest silhouette error: Gemini 3 Pro Image.** 95 % of the silhouette has a painted edge within 3 px (median offset 0.24 px), and robust IoU is 0.89. But the gate admitted only 2 of 4 tiles (pose-drift probability 0.5), and it is 3× the price of Seedream 5.5.
- **Best balance: Nano Banana 2.1.** It is second-best on robust IoU (0.82), 0.88 on edges, and 3.56 quality at $0.063.
- **Cheapest that registers: FLUX 3 Klein**, at 0.86 on edges for $0.014. FLUX 3 Klein 4B/9B are not separately listed on OpenRouter; this is the listed `flux-3-image-klein`.
- **Seedream 5.5**, the current default, has the best quality score and 4/4 admitted. Its registration is mid-pack (0.87), not as bad as its pipeline IoU says.
- **Superseded by §18:** the edge measure above was a first version. Re-scored with the final registration score, the ranking changes. §18 has the current table.
- **The pipeline's own silhouette IoU mostly measures the backdrop.** It thresholds colour distance from the corner median, so a studio gradient or soft ground shadow counts as foreground: Seedream 5.5 scores 0.40 on it but 0.87 on edge registration. The existing auto-retry below 0.78 therefore fires on good paints. Replacing it with the edge measure is a cheap fix (not done; it changes v2 behaviour).
- **Caveats:** one sample per model, one seed, one asset. Differences of a few hundredths are noise, and all quality scores fall between 3.4 and 3.6. GPT Image 2.6 Flare scores high IoU but low edge registration because it moves and resizes the building slightly (bbox scale 1.08).

## 15. Mapillary-first texturing ("ZERO-CREDITS-POTEMKIN"): not as proposed

A separate feasibility review (code, public docs and licences) plus real API metadata queries on 2026-11-29. Metadata only; no imagery was downloaded.

| site (bbox) | images | captured | panoramas | sequences | pose fields populated | finding |
|---|---|---|---|---|---|---|
| SoHo, Greene St Broome–Spring | 97 | 2014–2020, **none since 2021** | 0 % | 5 | 100 % | all forward-facing, 3–8 m spacing: ≤ 2 frames see any facade point at ≤ 60° incidence |
| Kyoto, Sannenzaka | 568 | 2013–2026 (45 since 2021) | 19 % | 31 | 94 % | best: a 2018 panorama walk, about 8 usable frames per point; recent captures are 12–14-frame panorama sequences, about 9 m apart |
| Kyoto, Gion Shinbashi | 1,252 | 2017–2024 (931 since 2021) | 3 % | 37 | 100 % | recent sequences are forward-facing 1080p; the one sequence that passed the automatic gate has all 19 frames at one spot (no baseline), a false pass |

- **MATCH does not exist.** The API searches by bbox, sequence, date, creator and camera, not by architectural typology, so typology matching would be hand-curated bboxes.
- **ALIGN does not apply to a generic blockout.** Photos of a real building have that building's bays and floor heights. Registration only works for a blockout of that same building. Mapillary already provides its own SfM poses (`computed_rotation`, `computed_geometry`, `camera_parameters` on 94–100 % of images), which beat MapAnything's pose-free mode (6–53° error in §9).
- **Licensing.** Imagery is CC BY-SA, so a baked atlas is very likely an adaptation and must itself be BY-SA with credits. Mapillary's terms also restrict commercial use and "mere redistribution". This needs a lawyer before any shipped game asset; open demo scenes are the low-risk use.
- **The invariants do not hold.** "Zero seam bleed": the measured seam step is 0.11 even with exact cameras (§7). "< $0.15 per block" and "≥ 75 % fewer paint calls" are both unmeasured, and recorded block runs cost $0.96–4.44.
- **Worth building, in order:**
  1. A coverage and obliquity gate (½ day).
  2. 1–3 rectified real facade crops as painter style references. This improves fidelity but adds about $0.008 per call and removes no calls (about 1 day).
  3. Facade plane-fit and ortho-rectification from Mapillary's own poses (2–3 days), only for blockouts of specific real buildings.
- **Do not build** MapAnything pose-free alignment or Metric POM from street imagery.
- **Kill test:** the SoHo proof already fails on data (no frames since 2020, no side-facing coverage). Kyoto is marginal.

## 16. Full paid loop, generations 0 → 5

`run_coevolution_v3.mjs --allow-paid-paint` ran the full loop end to end, published to `public/coevolution-chapel-v3/`. Generations 0–2 came first; generations 3–5 were added with `COEVO_TOTAL_GENS=5 COEVO_RESUME_FROM_GEN=3`.

Each generation:
1. GPT-6.1 Terra sculpts parametric kitlib code (capped at $2.50 per generation; never reached).
2. The geometry tool checks and audits the result, and MuJoCo 4.0 + CoACD audits physics and bell swing.
3. Seedream 5.5 paints a 2×2 grid, anchored to the frozen generation-0 reference grid.
4. MapAnything measures depth, then proposals, the depth-fused hull, guides and the confidence-gated bake run.

v3 files are written as `v3_gen*`, so the tracked `v2_gen*` scripts were not touched.

| gen | triangles | 0x8007 details | physics score / bell swings | sculptor turns, cost | paint cost | depth noise floor (mm) | mean normal residual (°) | proposals routed by metric | bake overlap PSNR ungated → gated (dB) |
|---|---|---|---|---|---|---|---|---|---|
| 0 | 1,330 | 0 | 100 / – | – | $0.088 (2 tries) | 98.9 | 17.62 | 1 of 8 | 17.9 → 18.7 |
| 1 | 3,958 | 365 | 100 / yes | 28, $0.194 | $0.052 | 92.9 | 17.75 | 0 of 6 | 18.4 → 19.2 |
| 2 | 7,294 | 676 | 100 / yes | 9, $0.080 | $0.052 | 91.4 | 17.95 | 0 of 6 | 18.0 → 18.8 |
| 3 | 7,450 | 778 | 100 / yes | 9, $0.069 | $0.052 | 94.2 | 17.96 | 0 of 6 | 18.6 → 19.4 |
| 4 | 7,690 | 2,810 | 100 / yes | 12, $0.083 | $0.052 | 91.3 | 18.00 | 1 of 6 | 18.6 → 19.4 |
| 5 | 7,930 | 3,204 | 100 / yes | 7, $0.064 | $0.052 | 92.6 | 18.17 | 0 of 6 | 18.6 → 19.4 |

- **The machinery works end to end.** Every generation produced valid, watertight geometry with physics score 100 and a free-swinging bell. Each sculptor pass cost $0.06–0.19, far under the cap.
- **The sculptor used the noise information correctly.** From generation 3 on, its code notes that all metric proposals are below the noise floor and sizes elements from the painted views and existing datums.
- **The loop's own convergence measure does not improve after generation 1.** Mean normal residual rises slightly (17.6° → 18.2°), and the depth noise floor stays at 91–99 mm. Generation 1 added the large elements (porch canopy, finial, bell). Generations 2–5 add centimetre-scale refinements and thousands of surface details, which neither the normal residual nor MapAnything can see from the 20 m four-corner rig.
- **Paint is held still on purpose.** Each generation's paint is anchored to the frozen generation-0 landmark, so the target barely changes between generations.
- **Confidence gating helps the bake in every generation** (+0.8 dB). The gate still suppresses 77 % of candidate pixels.
- **Implication:** beyond generation 1–2 this loop has no measurement that rewards or penalises the refinements. Close-range per-feature captures (§11), or an image-space comparison at higher resolution, would be needed before more generations are worth paying for.

## 17. Spend for the follow-up

| item | cost |
|---|---|
| One real Seedream 5.5 grid + view gate (§13) | $0.044 |
| Paint-model bake-off: 8 models + view gate (§14) | $0.627 |
| Full loop gens 0–5: 6 paints, 5 sculptor passes, gates (§16) | $0.846 (`state.json` records $0.837) |
| Mapillary metadata queries, close-range captures, MPS runs | $0 |
| FLUX 3 Klein loop, gens 0–1 (§19) | $0.215 (`state.json` records $0.209) |
| **Total** | **≈ $1.73** |

## 18. Silhouette check replaced by paint registration (2026-11-29)

The pipeline's "silhouette IoU" thresholded colour distance from the top-corner backdrop. Studio gradients, vignettes and soft ground shadows therefore counted as foreground: Seedream 5.5 paints that sit almost exactly on the blockout scored 0.36–0.48, below the 0.78 retry threshold. In the baker the same IoU was computed from the MapAnything validity mask instead, so every view scored about 0.98 there. The bbox snap and the view weighting therefore never did anything on MapAnything runs.

**New: `coevolution/paint_registration.py`** (numpy + scipy + Pillow, runs under the painter's system Python):

1. Painted edges above the 80th gradient percentile are binned by orientation (8 bins, ±1-bin tolerance).
2. Each blockout silhouette pixel looks up the distance to the nearest painted edge of matching orientation. Occlusion edges inside the building are added only for close-ups with fewer than 300 outer-silhouette pixels; a view with no usable cue gets no verdict.
3. A search over shift (±16 px at G = 512) and scale (±6 %) finds the best alignment.

It reports `score` (share of silhouette pixels within 3 px of a matching edge, as painted), `aligned` (the same after the best alignment) and the alignment itself.

| where | before | now |
|---|---|---|
| `mv_grid_paint.mjs` split, ranking, early stop | IoU ≥ 0.78 (gate off); `2.2 × IoU` in the rank | every measurable tile `aligned` ≥ 0.90; `2.2 × mean aligned − 1.0 if rejected` in the rank; legacy IoU still logged |
| `views.json`, `state.json`, landmark bank | `meanSilhouetteIou` | `meanRegistration`, `meanAlignedRegistration`, `registrationAccepted` + per-view `registration`; legacy field kept |
| `bake_v2_mrf_poisson.py` snap | painted-foreground bbox vs blockout bbox, gated on IoU ≥ 0.65 | the found alignment, applied when it gains ≥ 3 % of silhouette pixels |
| `bake_v2_mrf_poisson.py` view weight | `IoU⁵` (≥ 0.68) else `0.02·IoU³` | `aligned⁸`; unmeasurable views keep weight 1; `--legacy-silhouette` restores the old path for A/B |
| `paint_model_bench.mjs` | IoU + bbox | the same score; `paint_registration.py bench` re-scores; `score_paint_registration.py` removed |
| Observatory | "Mean IoU" | "Registration x → y aligned" |

Not changed: the v1 pipeline (`capture_and_paint.mjs`, `bake_generation.py`) still uses its own IoU, and `local_depthpro2.py` still writes `meanSilhouetteIou` from its depth mask.

**Calibration: 52 labelled cases, $0.** The labelled set:

- **Good:** synthetic fixtures; 12 real paid Seedream tiles from generations 0, 3 and 5; 6 bench models × 2 tiles; real tiles shifted by 4/8/16 px or scaled by 1.03/1.05 (offsets the snap should undo).
- **Bad:** Qwen (reframed); a 24 px shift, which is beyond the search range; 10 % scale; 4° rotation; a 24 px shift buried in random line clutter; a blank backdrop.

Six scorer settings were compared by the margin between the worst good and best bad `aligned` score:

| setting | worst good | best bad | margin |
|---|---|---|---|
| **global 80th percentile, orientation bins (adopted)** | **0.910** | **0.893** (scale 1.10) | **+0.018** |
| global 88th, orientation vs blurred silhouette | 0.750 | 0.761 | −0.011 |
| local 75th in a band around the silhouette, bins | 0.766 | 0.793 | −0.027 |
| global 88th, no orientation | 0.777 | 0.901 | −0.124 |

Bad cases with the adopted setting:

| case | aligned |
|---|---|
| Qwen | 0.42–0.58 |
| 24 px shift (± clutter) | 0.79–0.82 |
| 4° rotation | 0.85 |
| 10 % scale | 0.89 |
| blank backdrop | 0 |

The margin is narrow, so treat 0.88–0.92 as a judgement call. A false rejection costs one extra grid (about $0.05), and the best try is still kept. Rotation is not searched; a 2° rotation scores 0.87. GPT Image 2.6 Flare, which moves the building by up to 18 px, comes out at 0.91–0.94 after alignment: correctable, not bad.

**Painter path on the paid grids, offline:**

| grid | as painted | aligned | verdict | largest correction |
|---|---|---|---|---|
| generation 0 | 0.79–0.85 | 0.91–0.96 | accepted | 11 px shift, 7 % scale (`v2-nw`) |
| generation 5 | 0.80–0.91 | 0.91–0.97 | accepted | 11 px down, 5.5 % smaller (`v3-ne`) |

**A/B bake of generation 5** (same views, MapAnything maps and atlas size; only the weighting differs):

| | legacy silhouette IoU | paint registration |
|---|---|---|
| view weights | IoU 0.98 for all views (from the MapAnything mask), no snap | 0.42–0.73, all four views snapped (up to 11 px, scale 0.945) |
| overlap PSNR on texels seen by ≥ 2 views, ungated / gated | 18.63 / 19.41 dB | **19.63 / 20.39 dB** |
| RGB step across MRF seams after stitching | 0.2686 | 0.2631 |
| MRF seam edges | 33,476 | 32,323 |
| multi-view overlap / painted texels | 63.8 % / 82.98 % | 65.9 % / 83.16 % |
| bake time | 26 s | 49 s (registration search, about 6 s per view) |

**The eight-model bench re-scored** (4 tiles each; replaces the edge column of §14):

| model | as painted | aligned (min) | accepted | legacy IoU | cost |
|---|---|---|---|---|---|
| google/gemini-3-pro-image | 0.984 | 0.985 (0.976) | yes | 0.919 | $0.141 |
| google/gemini-nano-banana-2.1 | 0.974 | 0.973 (0.957) | yes | 0.794 | $0.063 |
| bytedance-seed/seedream-5-0-pro | 0.960 | 0.984 (0.981) | yes | 0.640 | $0.090 |
| black-forest-labs/flux-3-image-klein | 0.959 | 0.985 (0.979) | yes | 0.520 | **$0.014** |
| black-forest-labs/flux-3-image | 0.946 | 0.965 (0.945) | yes | 0.473 | $0.048 |
| bytedance-seed/seedream-5-5 (default) | 0.902 | 0.940 (0.927) | yes | 0.398 | $0.043 |
| openai/gpt-image-2.6-flare | 0.785 | 0.940 (0.913) | yes | 0.833 | $0.188 |
| qwen/qwen-image-3 | 0.456 | 0.707 (0.424) | **no** | 0.522 | $0.033 |

- **Seedream 5.5, the current default, registers worst of the accepted models.** It needs the snap (0.90 → 0.94).
- **FLUX 3 Klein matches Gemini 3 Pro after the snap** at a tenth of the price. Its bison-1 quality score was lower (3.41 vs 3.60).
- One sample per model, one asset.

Tests: `coevolution/test_paint_registration.py` (7, synthetic: a backdrop gradient the old IoU fails on, recovered shift and scale, gross misregistration, blank paint, close-ups with and without depth) pass under both Python environments.

## 19. Bake artefact fixes, FLUX 3 Klein run, demo video (2026-11-30)

### Bake artefacts

Baked results from §16 showed four kinds of artefact:

- **Ghost decals:** a painted porch canopy smeared onto a flat wall, because each view projects a feature the geometry lacks onto different texels.
- **Halos:** backdrop colour along silhouette and occlusion edges.
- **Patchwork:** per-view brightness steps between MRF regions.
- **Flat unseen faces:** a single median colour on every texel no view saw.

`bake_v2_mrf_poisson.py` now addresses each one. Each fix can be switched off for A/B testing, and the manifest records which were on.

| artefact | fix | flag to switch it off |
|---|---|---|
| ghost decals | multi-view photo-consistency. Where views' local colour disagrees by more than 0.30 RGB, the outlier view (or both of two views) is dropped, widened by one cell. | `--no-consistency` (`--consistency-thr`) |
| halos | projections within a few pixels of silhouette and occlusion edges are down-weighted | `--no-edge-guard` |
| patchwork | each view's colour is matched per material to the cross-view median before the MRF | `--no-view-color-match` |
| flat unseen faces | bilinear push-pull fill from the material's robustly clamped (10–90 %) colours, darker on downward faces, plus tiled grain from a real painted patch | `--flat-fill` |

**A/B on Klein generation 0** (same views, MapAnything maps, registration weighting and 2048 atlas; reproduced on 2026-11-30, about 33 s per bake, $0):

| | fixes off | fixes on |
|---|---|---|
| RGB step across MRF seams, before / after stitching | 0.2719 / 0.2611 | **0.1879 / 0.1800** |
| MRF seam edges | 35,305 | **28,573** |
| overlap PSNR on texels seen by ≥ 2 views, ungated / gated | 18.76 / 19.36 dB | 19.06 / 19.54 dB |
| projected-height step across seams | 0.225 mm | 0.154 mm |
| view samples rejected as inconsistent | – | 12.57 % |
| texels painted from views / filled | 85.69 % / flat median | 76.42 % / push-pull |

- The ghost canopy is gone in the A/B sheet (`public/coevolution-v3-fixture/results/…_klein_gen0_ab5.png`).
- The painted share drops because rejected cells are filled instead of keeping a ghost.
- Seam step and PSNR are measured on the colour-matched views, so part of the gain comes from the fix itself. The visual sheet is the stronger evidence.

### Painter and robustness

- **FLUX 3 Klein is the default painter** (`COEVO_PAINT_MODEL` or `--paint-model` switch it). It registered 0.985 after the snap in §18 at $0.014 per grid.
- **Physics checks can no longer hang a run:**
  - the sculptor kills the whole process group on timeout, so orphaned bell tests no longer starve the CPU;
  - CoACD runs in a spawned child, 30 s per call, 120 s in total, on at most 6,000 triangles. A 45-minute hang now takes about 32 s.
- **Resume and guards:** `COEVO_RESUME_FROM_GEN` and `COEVO_RESUME_SKIP_SCULPT` restart a stopped generation without paying for the sculptor again. MapAnything refuses to start below `COEVO_MIN_FREE_DISK_GB` (default 3 GB).
- **Spend accounting fix:** `agent_sculptor.py` did not add two kinds of billed call to `state.json`, so recorded spend was low by about 4 % of sculptor cost:
  - its text-only last turn;
  - its bison-1 quality-gate calls.

  Both are now logged. `make_v3_demo_assets.py --log` prefers the sculptor's own report for older runs.

### Klein run (`public/coevolution-chapel-v3-klein/`): stopped after generation 1

| gen | triangles | 0x8007 details | physics | sculptor | paint | registration as painted → aligned |
|---|---|---|---|---|---|---|
| 0 | 1,330 | 0 | 100 / – | – | $0.015 | 0.959 → 0.984 |
| 1 | 3,790 | 189 | 100, 0 clips; **bell jammed** (4 contacts, turns 3.7°) | 29 turns, $0.170 | $0.030 (2 tries + view gate) | 0.949 → 0.966 |

- Generation 0 is complete: noise floor 71.6 mm and 8 proposals (6 structural, 2 surface relief). It was re-baked with the fixed baker.
- Generation 1 never got depth, proposals or a bake:
  1. The disk filled twice: once while capturing, once at MapAnything's free-disk guard.
  2. After old runs and caches were removed, the third paint attempt got HTTP 402 because the OpenRouter account had no credit.
- The run was not continued: no further paid calls by decision. Spend: $0.215.

### Tech demo video

The video is 91 s, 1080p30, deterministic, and costs $0 to re-render:

- `coevolution/make_v3_demo_assets.py` packs the run's facts and stills into `<run>/demo/`.
- `coevolution/render_v3_demo.mjs` steps `coevolution-v3-demo.html` frame by frame into ffmpeg.

It covers:

1. Capture, paint, registration, depth, proposals and bake on Klein generation 0. The bake is shown as static renders.
2. The sculptor's code and previews, the generation 0 → 1 morph and the MuJoCo audit.
3. The stop, followed by generations 2–5 from the §16 Seedream run as its own static renders, labelled as that run, with the final grid and collision hulls.

All 3D in the video is clay with a light triangle wireframe. Baked textures appear only as stills.

```
python3 coevolution/make_v3_demo_assets.py --run public/coevolution-chapel-v3-klein --log public/coevolution-v3-fixture/klein_run.log \
  --previous-state public/coevolution-v3-fixture/results/coevolution-chapel-v3_state.json --previous-total-usd 0.846 \
  --previous-sheet <gen0-5 sheet> --previous-grid <gen5 grid> --previous-xray <gen5 xray> \
  --bake-fix-sheet public/coevolution-v3-fixture/results/coevolution-v3-fixture_bakeab2_coevolution-chapel-v3-klein_gen0_ab5.png
node coevolution/render_v3_demo.mjs --run /coevolution-chapel-v3-klein --out coevolution_v3_demo.mp4
```

### What was deleted for disk space

- With the user's approval, old co-evolution runs (2.4 GB, including the §16 run folder `public/coevolution-chapel-v3/` with its GLBs and bakes) and app caches (0.8 GB) were removed when the disk filled during the Klein run.
- Their key outputs were kept in `public/coevolution-v3-fixture/results/` (13 files: states, benchmark JSONs, the A/B sheets), which is why the video shows generations 2–5 as stills.
