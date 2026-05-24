# audio-viz8 — persistent neural cores

A 3D volumetric LED visualizer that reincorporates the **vibe of `volumetric-led` mode 5** on top of the v7 audio pipeline.

Live: https://cytonomy.github.io/audio-viz8/ (after first push)

## What's different from v7

v7 nailed the "audio-reactive 3D dendrite explosion" mechanic but lost some of the qualities of volumetric-led mode 5 that made it feel alive. v8 brings those back:

| Quality | v7 | v8 |
|---|---|---|
| **Center persistence** | Soma fades with the rest of the burst | Soma + inner shells stay vivid for the **full lifespan** |
| **Color evolution** | Color baked at growth time (depth → palette) | Color **shifts through the palette over time** — what's orange becomes yellow becomes green as the burst ages |
| **Burst density** | Up to 80 simultaneous bursts, snappy spawn cadence | **Sparser**: 25 burst cap, longer refractories — each burst gets to breathe |
| **Branch topology** | 4–7 primary tips, MAX_BRANCHES=7 | 4–5 primary tips, **MAX_BRANCHES=5** — leaner, more sculptural trees |

## Inherited from v7

Same audio pipeline: mic input → AnalyserNode FFT + Meyda + pitchy + Silero VAD → 14-band relative-energy bands + 7 entity detectors (kick/snare/hat/voice/brass/synth/pad). Same accumulator-based spawn cadence, same silence gate, same per-entity 5-stop palettes, same depth-driven dot thickness in the renderer.

## Controls

- Tap / click to enable mic
- Drag to orbit, scroll to zoom
- `H` HUD · `F` fullscreen · `B` mute bands · `N` noise filter · space pause

Lineage: audio-viz3 (2D particle) → audio-viz6 (14-band palette + swirl) → volumetric-led mode 5 (3D voxel neurons) → audio-viz7 (merge) → **audio-viz8 (mode-5 reinjection)**.
