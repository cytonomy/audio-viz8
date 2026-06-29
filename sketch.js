// sketch.js — p5 setup/draw glue, camera, UI, input.
// Sits at the top of the dependency tree; everything else is loaded into
// global scope by index.html's <script> tags before this file runs.
//
// Visual model: ephemeral bursts (see visual/bursts.js). Per frame we run
// the audio profiler + entity detectors, then check threshold-cross + per-
// source refractory per band/entity. Each cross spawns a fresh Burst at a
// jittered position around the source's "home region" in the cube. Bursts
// walk their own dendrite tree, propagate an AP, fade, and self-cull.

// ─── Camera state (lifted from volumetric-led) ──────────────────────
let camRotX = -0.35;
let camRotY = 0.55;
let camZoom = 1.0;
let isDragging = false;
let lastMouse = { x: 0, y: 0 };
const ROTATE_SPEED = 0.0025;
let paused = false;
let mutebands = false;     // B-key toggles to silence band bursts (entity-only)

// ─── HUD elements ───────────────────────────────────────────────────
let hudEl, entitiesEl, startEl;
let hudVisible = false;

// ─── Per-source spawn state ─────────────────────────────────────────
// Edge-cross + refractory per band, with energy ACCUMULATION between bursts.
// Each frame we add the band's relativeEnergy into bandEnergyAccum[i].
// When the band crosses SPAWN_LEVEL and refractory is clear, we fire with
// intensity = saturating function of the accumulator, then reset it.
// Net effect: a brief loud band fires a small burst; sustained loud bands
// fire larger bursts ("batched/aggregated signal"). Sustain re-fire disabled
// (set to a very large number) so every burst feels like a discrete event.
// v8 onset detection: per-band SPECTRAL FLUX with ADAPTIVE THRESHOLD.
// Grounded in Bello et al. 2005 (Eq. 21) + the online median+MAD variant
// widely used in streaming anomaly detection. Per band, per frame:
//   flux        = max(0, currentEnergy - lastEnergy)     -- positive Δ only
//   median      = median of last W flux samples
//   MAD         = 1.4826 · median(|flux - median|)        -- robust σ
//   threshold   = median + λ · max(MAD, ε)
//   fires       = flux > threshold  AND  refractory clear
// Why median+MAD on flux: both center (median) AND scale (MAD) are outlier-
// robust, so a "boom da da boom da da" kick pattern at <50% duty cycle has
// most window samples near zero → median stays low → kick peaks remain many
// σ above the threshold forever. A constant tone has flux ≈ 0 everywhere
// → never fires. (A constant tone WITH steady AM at the same period could
// raise the median; not a realistic music case.)
const BAND_REFRACTORY = 36;          // ~600ms between fires per band (>100 BPM cap)
const BAND_WINDOW = 120;             // 2 seconds of flux history at 60fps
const BAND_MIN_SAMPLES = 12;         // need this many samples before stats are trusted
const BAND_MAD_FLOOR = 1e-4;         // silence guard: prevents MAD=0 blowups
const bandLastSpawn   = new Array(14).fill(-999);
const bandLastEnergy  = new Array(14).fill(0);
const bandHistory     = Array.from({length: 14}, () => new Float32Array(BAND_WINDOW));
const bandHistoryWrite = new Array(14).fill(0);
const bandHistoryCount = new Array(14).fill(0);
// Scratch buffer reused across band stat computations (avoid GC churn).
const _bandSortScratch = new Float32Array(BAND_WINDOW);
const _bandDevScratch  = new Float32Array(BAND_WINDOW);

// ─── v8.1 "decisive firing" gate ────────────────────────────────────
// Problem this fixes: dominant-only firing already picks ONE band/frame, but
// in dense music *some* band crosses its λ-threshold almost every frame, so a
// different band fires nearly every frame (~60/sec) — reads as "all frequency
// ranges going off indiscriminately." These three knobs make a band fire only
// when it presents a CLEAR, isolated transient. Dial all three down toward
// (0, 0, 0) to return to the old permissive behavior.
//   GLOBAL_REFRACTORY — min frames between ANY two band fires. The single
//                       biggest "calm the cadence" lever (9 → ≤ ~6-7 fires/sec).
//   MIN_FIRE_SIGMAS   — absolute σ-above-median floor the winner must clear,
//                       on top of its per-band λ. Ensures a real transient.
//   DOMINANCE_MARGIN  — the winner must lead the 2nd-loudest above-threshold
//                       band by this many σ. When the whole spectrum lights up
//                       evenly (mush), nothing fires; one band must clearly own
//                       the moment — i.e. "a clear signal for a given range."
const GLOBAL_REFRACTORY = 8;     // frames (~130ms) between any two band fires
const MIN_FIRE_SIGMAS   = 2.8;   // winner must be ≥ this many σ over its median
const DOMINANCE_MARGIN  = 0.8;   // …and ≥ this many σ clear of the runner-up band
let bandLastAnySpawn = -999;     // frameTick of the last band burst (any band)
let bandDominantIdx  = -1;       // current frame's leader band (for HUD highlight)

// Per-band λ gradient: bass needs a stronger transient (~2.6σ) to fire,
// treble is more sensitive (~1.7σ). Linear by index 0..13. Combined with
// the per-band lifespan/nodes gradient = bass plays "punchy", treble plays
// "delicate persistent shimmer".
function _bandLambdaFor(i) {
  const t = i / 13;
  return 2.6 - t * 0.9;             // sub-bass 2.6 → air 1.7
}

// Compute median + MAD of band i's flux history. Returns null if not enough
// samples (cold start). Uses sort on a fresh scratch view each call —
// O(W log W) per band per frame ≈ 800 ops × 14 bands = 11k ops/frame; trivial.
function _bandStats(i) {
  const n = bandHistoryCount[i];
  if (n < BAND_MIN_SAMPLES) return null;
  const hist = bandHistory[i];
  const arr = _bandSortScratch.subarray(0, n);
  for (let k = 0; k < n; k++) arr[k] = hist[k];
  arr.sort();
  const median = arr[n >> 1];
  const dev = _bandDevScratch.subarray(0, n);
  for (let k = 0; k < n; k++) dev[k] = Math.abs(hist[k] - median);
  dev.sort();
  const mad = dev[n >> 1] * 1.4826;
  const sigma = Math.max(mad, BAND_MAD_FLOOR);
  return { median, sigma };
}
function _bandLifespanFor(i) {
  const t = i / 13;
  return Math.round(80 + t * 220);   // 80 (bass: short) → 300 (air: long)
}
function _bandApFramesFor(i) {
  const t = i / 13;
  return Math.round(45 + t * 70);    // 45 (bass) → 115 (air)
}
function _bandBaseNodesFor(i) {
  const t = i / 13;
  return Math.round(140 - t * 80);   // 140 (bass: chunky) → 60 (air: slender)
}

const ENTITY_SPAWN_LEVEL = 0.65;     // v8: ↑ from 0.55 — even more decisive
const ENTITY_REFRACTORY = {          // v8: ~1.6× v7 — sparser overall
  kick: 34, snare: 28, hat: 20, voice: 48, brass: 58, synth: 86, pad: 144
};
const ENTITY_ACCUM_SAT = 2;          // accumulator (units of above-threshold lv·frames) → intensity 1.0
const entityLastSpawn = {
  kick: -999, snare: -999, hat: -999, voice: -999, brass: -999, synth: -999, pad: -999
};
const entityEnergyAccum = {
  kick: 0, snare: 0, hat: 0, voice: 0, brass: 0, synth: 0, pad: 0
};
let frameTickV7 = 0;                 // local frame counter independent of p5's

// Entity spawn home positions, expressed as FRACTIONS of grid half-extent so
// the layout scales with resolution. Multiplied by VOXEL_GRID/2 at spawn.
// Each spawn jitters by ~12% of the grid so two kicks never land on the same
// voxel — keeps visual variety without losing "kick lives down here" identity.
const entityHomes = {
  kick:  { x:  0.0, y:  0.4, z:  0.0 },
  snare: { x:  0.4, y:  0.15, z:  0.0 },
  hat:   { x:  0.0, y: -0.4, z:  0.4 },
  voice: { x:  0.0, y:  0.0, z: -0.4 },
  brass: { x: -0.4, y:  0.0, z:  0.3 },
  synth: { x:  0.3, y: -0.15, z: -0.3 },
  pad:   { x: -0.3, y: -0.25, z: -0.15 }
};
const BURST_JITTER_FRAC = 0.28;     // fraction of grid half-extent — visible spread

// Global silence gate: blocks burst spawning when room is below this RMS.
// Prevents mic-on / no-audio ambient (HVAC, keyboard, fan) from crossing per-
// band thresholds and firing false bursts. Entities already have their own
// SILENCE_RMS gate in entities.js (0.005); this is a redundant outer guard
// applied uniformly to bands + entities.
const SILENCE_GATE_RMS = 0.012;

function setup() {
  createCanvas(windowWidth, windowHeight, WEBGL);
  pixelDensity(Math.min(displayDensity(), 2));
  initVoxels();

  hudEl = document.getElementById("hud");
  entitiesEl = document.getElementById("entities");
  startEl = document.getElementById("start");
  startEl.addEventListener("click", _onStartTap, { once: false });
  startEl.addEventListener("touchstart", _onStartTap, { once: false, passive: false });

  noFill();
  perspective(PI / 3, width / height, 1, 5000);
}

function draw() {
  background(RENDER_BG[0], RENDER_BG[1], RENDER_BG[2]);

  if (!paused) {
    frameTickV7++;
    profileFrame();
    if (typeof window.__v7Pitch !== "undefined") window.__v7Pitch.tick();
    // v8: entity detection runs (cheap, populates HUD bars) but no entity
    // bursts spawn — the visual is purely frequency-range-driven via the
    // 14-band pitch mapping in spawnFromBands().
    detectEntities();
    spawnFromBands();
    decayVoxels();
    stepBursts();
  }

  // ─── Camera ─────────────────────────────────────────────────────
  const totalSize = VOXEL_GRID * VOXEL_SPACING;
  // Camera distance multiplier — lower = closer = cube fills more viewport.
  const camDist = totalSize * 0.55 / camZoom;
  if (!isDragging && !paused) camRotY += ROTATE_SPEED;
  const cosX = Math.cos(camRotX), sinX = Math.sin(camRotX);
  const camX = camDist * Math.sin(camRotY) * cosX;
  const camY = camDist * sinX;
  const camZ = camDist * Math.cos(camRotY) * cosX;
  camera(camX, camY, camZ, 0, 0, 0, 0, 1, 0);

  renderVoxels(window, false);
  _renderEntityBars();
}

// ─── Band burst spawning (v8: spectral flux + median+MAD adaptive) ──
// Per frame:
//   1. For each band, compute flux = max(0, currentEnergy - lastEnergy)
//   2. Push flux to that band's rolling history (BAND_WINDOW samples)
//   3. Compute median + MAD of history → adaptive threshold = median + λ·MAD
//   4. Eligible to fire iff flux > threshold AND refractory clear
//   5. Among all eligible, pick the one with highest (flux - median)/σ
//   6. Stash median, sigma, threshold, sigmas on the band record for HUD
function spawnFromBands() {
  if (mutebands) return;
  if (rms < SILENCE_GATE_RMS) {
    // Silence: clear lastEnergy so the next sound's flux starts from zero.
    for (let i = 0; i < frequencyRanges.length; i++) bandLastEnergy[i] = 0;
    bandDominantIdx = -1;        // drop the HUD leader highlight while quiet
    return;
  }

  // Find the two highest-σ bands that are above their own adaptive threshold.
  // leader = the clear standout (also drives the HUD highlight); runnerUp lets
  // us measure how isolated the leader is (the DOMINANCE_MARGIN test).
  let leaderIdx = -1, leaderSigmas = -Infinity;
  let runnerSigmas = -Infinity;
  for (let i = 0; i < frequencyRanges.length; i++) {
    const e = frequencyRanges[i].currentEnergy || 0;
    const flux = Math.max(0, e - bandLastEnergy[i]);
    bandLastEnergy[i] = e;

    // Append flux to ring buffer
    bandHistory[i][bandHistoryWrite[i]] = flux;
    bandHistoryWrite[i] = (bandHistoryWrite[i] + 1) % BAND_WINDOW;
    if (bandHistoryCount[i] < BAND_WINDOW) bandHistoryCount[i]++;

    const stats = _bandStats(i);
    if (!stats) continue;     // cold start, not enough samples yet

    const lambda = _bandLambdaFor(i);
    const threshold = stats.median + lambda * stats.sigma;
    const sigmas = (flux - stats.median) / stats.sigma;

    // Stash on band record for HUD display.
    const r = frequencyRanges[i];
    r.fluxValue = flux;
    r.fluxMedian = stats.median;
    r.fluxSigma = stats.sigma;
    r.fluxThreshold = threshold;
    r.fluxSigmasAbove = sigmas;

    // Rank only bands above their adaptive threshold (refractory checked later
    // on the winner, so the margin compares genuine simultaneous contenders).
    if (flux > threshold) {
      if (sigmas > leaderSigmas) {
        runnerSigmas = leaderSigmas;   // demote old leader to runner-up
        leaderSigmas = sigmas;
        leaderIdx = i;
      } else if (sigmas > runnerSigmas) {
        runnerSigmas = sigmas;
      }
    }
  }

  bandDominantIdx = leaderIdx;         // HUD reads this (matches what fired)
  if (leaderIdx < 0) return;

  // Decisive-firing gate: fire the leader only when it is a clear, isolated,
  // recent-enough transient. (runnerSigmas is -Infinity when the leader is the
  // only above-threshold band — the clearest case, so the margin auto-passes.)
  const margin = leaderSigmas - (runnerSigmas > -Infinity ? runnerSigmas : -Infinity);
  if ((frameTickV7 - bandLastAnySpawn)        <= GLOBAL_REFRACTORY) return;
  if ((frameTickV7 - bandLastSpawn[leaderIdx]) <= BAND_REFRACTORY)  return;
  if (leaderSigmas < MIN_FIRE_SIGMAS)                              return;
  if (margin < DOMINANCE_MARGIN)                                   return;

  const lambda = _bandLambdaFor(leaderIdx);
  // Intensity: σ above λ-threshold, saturating at +4σ → 1.0. Floor at 0.2
  // so even minimum-fire bursts have a visible footprint.
  const intensity = Math.max(0.2, Math.min(1, (leaderSigmas - lambda) / 4));
  _spawnBandBurst(leaderIdx, intensity);
  bandLastSpawn[leaderIdx] = frameTickV7;
  bandLastAnySpawn = frameTickV7;
}

// Pitch-to-position mapping (v5 idea in 3D). Band index → 3D zone in the
// cube: z-axis carries pitch (sub bass deep back → air deep front), y
// stratifies by group (bass top, mid middle, high bottom). x adds gentle
// per-band horizontal stagger so adjacent bands don't perfectly line up.
// Returns soma {x,y,z} in voxel coords with modest random jitter.
const BAND_ZONE_JITTER_FRAC = 0.10;     // ±10% of grid half-extent
function _bandZoneSoma(bandIdx) {
  const r = frequencyRanges[bandIdx];
  const half = VOXEL_GRID / 2;
  const cx = (VOXEL_GRID - 1) / 2;
  const cy = (VOXEL_GRID - 1) / 2;
  const cz = (VOXEL_GRID - 1) / 2;
  // z by band index 0..13 → -0.85..+0.85 of half-cube
  const zT = bandIdx / (frequencyRanges.length - 1);    // 0..1
  const zOff = (zT - 0.5) * 1.7 * half;                 // -0.85*half..+0.85*half
  // y stratification by group
  const yOff = (r.group === "bass" ?  0.45
              : r.group === "high" ? -0.45 : 0) * half;
  // x gentle stagger: alternating bands offset opposite sides
  const xOff = ((bandIdx % 2 === 0) ? -0.18 : 0.18) * half;
  const jit = half * BAND_ZONE_JITTER_FRAC;
  return {
    x: _clamp(Math.round(cx + xOff + (Math.random() - 0.5) * jit * 2)),
    y: _clamp(Math.round(cy + yOff + (Math.random() - 0.5) * jit * 2)),
    z: _clamp(Math.round(cz + zOff + (Math.random() - 0.5) * jit * 2))
  };
}

// All tree lengths scale with grid resolution so the visual density of a
// burst stays consistent regardless of how many LEDs the cube has.
const _GRID_TREE_SCALE = VOXEL_GRID / 16;       // 1 at GRID=16, 2 at GRID=32

// Band bursts spawn from cube center (±small jitter) — they're the
// "background spectrum chatter" layer, deliberately overlapping at the
// core so they don't compete with the entity bursts visually.
const CENTER_JITTER = 1.5;
function _centerSoma() {
  const cx = (VOXEL_GRID - 1) / 2;
  const cy = (VOXEL_GRID - 1) / 2;
  const cz = (VOXEL_GRID - 1) / 2;
  return {
    x: _clamp(Math.round(cx + (Math.random() - 0.5) * CENTER_JITTER * 2)),
    y: _clamp(Math.round(cy + (Math.random() - 0.5) * CENTER_JITTER * 2)),
    z: _clamp(Math.round(cz + (Math.random() - 0.5) * CENTER_JITTER * 2))
  };
}

// Entity bursts spawn at a random position within the entity's "zone" —
// each instrument gets its own neighborhood of the cube (kick low, hat
// high, voice back, brass left, etc.) with WIDE jitter so each new burst
// of the same instrument hops to a different spot within its zone. The
// visual effect: each instrument looks like a separate moving cluster.
const ENTITY_ZONE_JITTER_FRAC = 0.50;     // ±50% of grid half-extent
function _entityZoneSoma(name) {
  const h = entityHomes[name];
  if (!h) return _centerSoma();
  const half = VOXEL_GRID / 2;
  const cx = (VOXEL_GRID - 1) / 2;
  const cy = (VOXEL_GRID - 1) / 2;
  const cz = (VOXEL_GRID - 1) / 2;
  const jit = half * ENTITY_ZONE_JITTER_FRAC;
  return {
    x: _clamp(Math.round(cx + h.x * half + (Math.random() - 0.5) * jit * 2)),
    y: _clamp(Math.round(cy + h.y * half + (Math.random() - 0.5) * jit * 2)),
    z: _clamp(Math.round(cz + h.z * half + (Math.random() - 0.5) * jit * 2))
  };
}

// Pitch-modulated voice palette. When pitchy reports a confident f0, build
// a 5-stop gradient around an f0-derived base hue (low pitch = warm yellow,
// high pitch = cool magenta). Falls back to null when no pitch is available
// → Burst then uses the default static voice palette.
function _voicePaletteForPitch() {
  const f0 = (typeof window.voiceF0 === 'number') ? window.voiceF0 : voiceF0;
  const clarity = (typeof window.voicePitchClarity === 'number') ? window.voicePitchClarity : voicePitchClarity;
  if (!f0 || f0 < 80 || !clarity || clarity < 0.5) return null;
  // 80-500 Hz → hue 60° (yellow) to 300° (magenta).
  const t = Math.min(1, Math.max(0, (f0 - 80) / 420));
  const baseHue = 60 + t * 240;
  // Synthesize 5 stops sweeping lightness around the base hue, with the
  // outer stops slightly shifted toward complementary so the gradient
  // reads as a colored corona rather than a single hue everywhere.
  return [
    hslToRgb(baseHue + 30, 80, 22),
    hslToRgb(baseHue + 12, 85, 40),
    hslToRgb(baseHue,      90, 60),
    hslToRgb(baseHue - 22, 78, 76),
    hslToRgb(baseHue - 45, 65, 88)
  ];
}

// Per-band 5-stop palette synthesized from the band's hue. Core stays
// strongly saturated in the band's nominal hue; tip drifts ~30° forward
// on the color wheel and brightens to a washed pastel. Combined with v8's
// time-driven (depthFrac + age·0.003) palette index, each band burst has
// a recognizable hue identity but the tip color cycles as the burst ages.
function _bandPalette(hue) {
  return [
    hslToRgb(hue,        95, 22),   // deep saturated core
    hslToRgb(hue,        90, 42),
    hslToRgb(hue,        85, 60),   // band's nominal hue
    hslToRgb(hue + 15,   75, 75),
    hslToRgb(hue + 32,   60, 88)    // washed bright tip
  ];
}

function _spawnBandBurst(bandIdx, intensity) {
  const r = frequencyRanges[bandIdx];
  spawnBurst(
    _bandZoneSoma(bandIdx),
    r.rgb,
    r.rgb,
    {
      kind: "band",
      label: r.name,
      intensity,
      dynamicPalette: _bandPalette(r.hue),
      lifespan: _bandLifespanFor(bandIdx),
      apFrames: _bandApFramesFor(bandIdx),
      targetNodes: Math.round(_bandBaseNodesFor(bandIdx) * _GRID_TREE_SCALE * (0.6 + intensity * 1.2))
    }
  );
}

// ─── Entity burst spawning ──────────────────────────────────────────
// Accumulate per-entity fire level every frame; on threshold-cross + refractory
// clear, fire with intensity = accumulator / SAT. Bigger accumulator → bigger
// burst. Reset after spawn.
function spawnFromEntities(fires) {
  if (rms < SILENCE_GATE_RMS) {
    for (const name in entityEnergyAccum) entityEnergyAccum[name] = 0;
    return;
  }
  for (const name in entityHomes) {
    const lv = fires[name] || 0;
    // Only accumulate above-threshold contributions so ambient noise doesn't pool.
    if (lv > ENTITY_SPAWN_LEVEL) entityEnergyAccum[name] += (lv - ENTITY_SPAWN_LEVEL);
    if (lv < ENTITY_SPAWN_LEVEL) continue;
    if (frameTickV7 - entityLastSpawn[name] < ENTITY_REFRACTORY[name]) continue;
    // Hybrid intensity (see spawnFromBands): max of current spike and accumulator.
    const peakIntensity = Math.min(1, (lv - ENTITY_SPAWN_LEVEL) / 0.4);
    const accumIntensity = Math.min(1, entityEnergyAccum[name] / ENTITY_ACCUM_SAT);
    const intensity = Math.max(peakIntensity, accumIntensity);
    _spawnEntityBurst(name, intensity);
    entityLastSpawn[name] = frameTickV7;
    entityEnergyAccum[name] = 0;
  }
}

function _spawnEntityBurst(name, intensity) {
  const somaColor = entityPalette[name];
  // Per-entity tuning: kick is slow + chunky, hat is fast + thin, etc.
  // targetNodes scales with intensity so accumulated bursts grow up to 2.4×.
  // Lifespan bumped ~1.7× and apFrames bumped ~1.5× — bursts persist longer
  // and the AP wavefront reveals each tree more gradually. Trees feel like
  // they unfold rather than snap into shape, and stay visible long enough to
  // build up overlapping layers across the larger cube.
  const profiles = {
    kick:  { lifespan: 170, apFrames: 72,  nodes: 130 },
    snare: { lifespan: 120, apFrames: 50,  nodes: 95  },
    hat:   { lifespan: 75,  apFrames: 33,  nodes: 70  },
    voice: { lifespan: 150, apFrames: 68,  nodes: 110 },
    brass: { lifespan: 170, apFrames: 81,  nodes: 120 },
    synth: { lifespan: 200, apFrames: 90,  nodes: 130 },
    pad:   { lifespan: 250, apFrames: 108, nodes: 140 }
  };
  const prof = profiles[name];
  // Voice gets a pitch-modulated palette if pitchy is loaded + confident.
  const dynamicPalette = name === 'voice' ? _voicePaletteForPitch() : null;
  spawnBurst(_entityZoneSoma(name), somaColor, somaColor, {
    kind: "entity",
    label: name,
    intensity,
    paletteKey: name,
    dynamicPalette,
    lifespan: prof.lifespan,
    apFrames: prof.apFrames,
    targetNodes: Math.round(prof.nodes * _GRID_TREE_SCALE * (0.6 + intensity * 1.2))
  });
}

function _clamp(v) {
  return Math.max(1, Math.min(VOXEL_GRID - 2, v));
}

// v8 HUD: per-band row in the band's own RGB color. Bar visualizes flux
// against its adaptive threshold — threshold sits at the midpoint (char 6),
// so bars past the middle mean the band is above-threshold (firing-eligible).
// Numerics show current energy + σ-above-median for flux. Dominant band
// (the one that actually fired) bold-highlighted.
function _renderEntityBars() {
  if (!entitiesEl || !audioReady) return;

  // The leader band is computed once in spawnFromBands; reuse it so the HUD
  // highlight always matches the band the decisive-firing gate selected.
  const dominantIdx = bandDominantIdx;

  const lines = frequencyRanges.map((r, i) => {
    const e = r.currentEnergy || 0;
    const flux = r.fluxValue || 0;
    const thr = r.fluxThreshold || 0;
    const sg = r.fluxSigmasAbove || 0;
    const rgb = r.rgb;
    const colorCss = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;

    // Bar: flux as fraction of (2 × threshold). Threshold marker always at
    // char 6 (midpoint of 12) so bars past midpoint = firing.
    let barFrac = thr > 0 ? flux / (2 * thr) : 0;
    if (barFrac > 1) barFrac = 1;
    const bars = Math.max(0, Math.min(12, Math.round(barFrac * 12)));
    let bar = "";
    for (let k = 0; k < 12; k++) {
      if (k < bars) bar += "█";
      else if (k === 6) bar += "│";   // threshold marker at midpoint
      else bar += "·";
    }

    const isDominant = i === dominantIdx;
    const nameWeight = isDominant ? "font-weight:700;" : "";
    const sigmaStr = (sg >= 0 ? "+" : "") + sg.toFixed(1) + "σ";

    return `<div style="line-height:1.45;">`
      + `<span style="display:inline-block;min-width:78px;text-align:left;color:${colorCss};${nameWeight}">${r.name.toUpperCase()}</span>`
      + ` <span style="color:${colorCss};letter-spacing:0;">${bar}</span>`
      + ` <span style="color:#666;font-size:10px;">e=${e.toFixed(3)} Δ${sigmaStr}</span>`
      + `</div>`;
  });

  const litCount = typeof renderLitCount === "function" ? renderLitCount() : 0;
  lines.push(`<div style="margin-top:6px;color:#444;font-size:10px;">bursts ${BURSTS.length}/${BURST_CAP} · lit ${litCount}/${MAX_RENDER_VOXELS}</div>`);
  entitiesEl.innerHTML = lines.join("");
}

// ─── Audio start handshake ──────────────────────────────────────────
function _onStartTap(e) {
  if (e && e.preventDefault) e.preventDefault();
  if (audioReady) return;
  initAudio()
    .then(() => {
      startEl.classList.add("hidden");
      hudEl.classList.remove("hidden");
      entitiesEl.classList.remove("hidden");
      hudVisible = true;
      console.log("[v7] audio initialized · sample rate", audioContext.sampleRate);
    })
    .catch(err => {
      console.error("[v7] mic init failed", err);
      startEl.innerHTML = `<h1 style="color:#f44">mic permission denied</h1><p>refresh and try again, or check browser site settings</p>`;
    });
}

// ─── Camera input ───────────────────────────────────────────────────
function mousePressed() {
  if (!audioReady) return false;
  isDragging = true;
  lastMouse.x = mouseX;
  lastMouse.y = mouseY;
  return false;
}

function mouseDragged() {
  if (!isDragging) return false;
  const dx = mouseX - lastMouse.x;
  const dy = mouseY - lastMouse.y;
  camRotY -= dx * 0.006;
  camRotX -= dy * 0.006;
  camRotX = Math.max(-Math.PI / 2 * 0.95, Math.min(Math.PI / 2 * 0.95, camRotX));
  lastMouse.x = mouseX;
  lastMouse.y = mouseY;
  return false;
}

function mouseReleased() { isDragging = false; return false; }

function mouseWheel(event) {
  if (!audioReady) return;
  camZoom *= event.delta > 0 ? 0.93 : 1.07;
  camZoom = Math.max(0.4, Math.min(3.5, camZoom));
  return false;
}

function touchStarted() {
  if (!audioReady) return false;
  if (touches && touches.length) {
    isDragging = true;
    lastMouse.x = touches[0].x;
    lastMouse.y = touches[0].y;
  }
  return false;
}

function touchMoved() {
  if (!isDragging || !touches || !touches.length) return false;
  const dx = touches[0].x - lastMouse.x;
  const dy = touches[0].y - lastMouse.y;
  camRotY -= dx * 0.006;
  camRotX -= dy * 0.006;
  camRotX = Math.max(-Math.PI / 2 * 0.95, Math.min(Math.PI / 2 * 0.95, camRotX));
  lastMouse.x = touches[0].x;
  lastMouse.y = touches[0].y;
  return false;
}

function touchEnded() { isDragging = false; return false; }

function keyPressed() {
  if (key === 'h' || key === 'H') {
    hudVisible = !hudVisible;
    hudEl.classList.toggle("hidden", !hudVisible);
    entitiesEl.classList.toggle("hidden", !hudVisible);
  } else if (key === 'f' || key === 'F') {
    _toggleFullscreen();
  } else if (key === 'b' || key === 'B') {
    mutebands = !mutebands;
    console.log("[v7] band bursts:", mutebands ? "muted" : "on");
  } else if (key === 'n' || key === 'N') {
    const next = noiseFilterMode === "off" ? "native" : "off";
    setNoiseFilter(next).then(() => console.log("[v7] noise filter:", next));
  } else if (key === ' ') {
    paused = !paused;
  }
}

function _toggleFullscreen() {
  const el = document.documentElement;
  if (!document.fullscreenElement) {
    (el.requestFullscreen || el.webkitRequestFullscreen).call(el)
      .catch(e => console.warn("[v7] fullscreen failed", e));
  } else {
    (document.exitFullscreen || document.webkitExitFullscreen).call(document);
  }
}

function windowResized() {
  resizeCanvas(windowWidth, windowHeight);
  perspective(PI / 3, width / height, 1, 5000);
}
