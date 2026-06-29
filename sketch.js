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

// ─── Band firing (v8.2: viz5-style fixed-threshold dominant) ─────────
// Replaces v8.1's adaptive median+MAD onset model, which let the dominant
// band skitter frame-to-frame (it read as "janky"). This is audio-viz5's
// model ported onto v8's burst engine: every band has a FIXED energy
// threshold (set in visual/palette.js, calibrated like viz5 — bass very
// insensitive so rumble is ignored, treble ultra-sensitive so clean
// transients pop). Each frame we fire the SINGLE band with the highest
// energy/threshold RATIO among bands over their threshold. Because the
// thresholds are fixed, the dominant band tracks the music stably (a kick
// lights bass, a hat lights treble) instead of jumping around.
//
// viz5 fires every frame (cheap particles); v8 bursts are heavy branching
// trees, so we rate-limit with two cooldowns. Raise a value to fire less,
// lower it to fire more.
const THRESHOLD_SCALE      = 1.0;  // global sensitivity ×per-band thresholds (↑ = stricter)
const FIRE_GLOBAL_COOLDOWN = 5;    // min frames between ANY two bursts (~12/sec ceiling)
const FIRE_BAND_COOLDOWN   = 12;   // min frames before the SAME band can re-fire
const bandLastSpawn  = new Array(14).fill(-999);   // per-band last-fire frame (frameTickV7)
let bandLastAnySpawn = -999;       // last-fire frame across all bands
let bandDominantIdx  = -1;         // current dominant band index (for HUD highlight)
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

// ─── Band burst spawning (v8.2: viz5-style fixed-threshold dominant) ─
// profileFrame() already filled r.currentEnergy (0..1) and r.threshold for
// every band this frame. We pick the single band whose energy most exceeds
// its threshold (highest energy/threshold ratio) and fire ONE burst there,
// rate-limited by the two cooldowns. No flux / history / σ — just viz5's model.
function spawnFromBands() {
  if (mutebands) return;
  if (rms < SILENCE_GATE_RMS) { bandDominantIdx = -1; return; }

  // Dominant band = highest energy/threshold ratio among bands over threshold.
  let domIdx = -1, domRatio = 0;
  for (let i = 0; i < frequencyRanges.length; i++) {
    const r = frequencyRanges[i];
    const e = r.currentEnergy || 0;
    const thr = r.threshold * THRESHOLD_SCALE;
    if (thr <= 0 || e <= thr) continue;
    const ratio = e / thr;
    if (ratio > domRatio) { domRatio = ratio; domIdx = i; }
  }

  bandDominantIdx = domIdx;             // HUD highlight tracks the dominant band
  if (domIdx < 0) return;

  // Rate-limit the heavy bursts: global cooldown caps overall cadence, per-band
  // cooldown stops one band machine-gunning while it stays dominant.
  if ((frameTickV7 - bandLastAnySpawn)      <= FIRE_GLOBAL_COOLDOWN) return;
  if ((frameTickV7 - bandLastSpawn[domIdx]) <= FIRE_BAND_COOLDOWN)   return;

  // Intensity scales with how far over threshold the band is (viz5 mapped this
  // to particle count; here it drives burst size). ~0.2 at threshold → 1 near full.
  const r = frequencyRanges[domIdx];
  const thr = r.threshold * THRESHOLD_SCALE;
  const intensity = Math.max(0.2, Math.min(1, (r.currentEnergy - thr) / (1 - thr)));
  _spawnBandBurst(domIdx, intensity);
  bandLastSpawn[domIdx] = frameTickV7;
  bandLastAnySpawn = frameTickV7;
}

// Pitch-to-position mapping (v5 idea in 3D). Band index → 3D zone in the
// cube: z-axis carries pitch (sub bass deep back → air deep front), y
// stratifies by group (bass top, mid middle, high bottom). x adds gentle
// per-band horizontal stagger so adjacent bands don't perfectly line up.
// On top of the fixed zone, the locus DRIFTS slowly via Perlin noise so a
// band's bursts don't keep erupting from the exact same spot — the home point
// wanders coherently over time. A small per-burst random jitter sits on top
// so even two quick successive bursts don't stack on the same voxel.
const BAND_ZONE_JITTER_FRAC = 0.10;     // ±10% of half-extent — per-burst random scatter
const BAND_DRIFT_FRAC       = 0.30;     // drift amplitude as fraction of half-extent
const BAND_DRIFT_SPEED      = 0.0014;   // Perlin time step per frame (↑ = faster wander)

// Smooth per-(band,axis) drift offset in voxel units. Independent Perlin lanes
// (far-apart input offsets decorrelate the streams) advanced by frameTickV7, so
// each band's home point traces its own slow, organic path through the cube.
function _bandDriftOffset(bandIdx, axis) {
  const n = noise(bandIdx * 17.3 + axis * 101.7 + frameTickV7 * BAND_DRIFT_SPEED);
  return (n - 0.5) * 2 * (VOXEL_GRID / 2) * BAND_DRIFT_FRAC;
}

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
    x: _clamp(Math.round(cx + xOff + _bandDriftOffset(bandIdx, 0) + (Math.random() - 0.5) * jit * 2)),
    y: _clamp(Math.round(cy + yOff + _bandDriftOffset(bandIdx, 1) + (Math.random() - 0.5) * jit * 2)),
    z: _clamp(Math.round(cz + zOff + _bandDriftOffset(bandIdx, 2) + (Math.random() - 0.5) * jit * 2))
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

// v8.2 HUD: per-band row in the band's own RGB color. Bar shows the band's
// energy against its FIXED threshold — the threshold sits at the midpoint
// (char 6), so bars past the middle mean energy > threshold (firing-eligible).
// Numerics show current energy + its energy/threshold ratio. The dominant band
// (the one that fires) is bold-highlighted.
function _renderEntityBars() {
  if (!entitiesEl || !audioReady) return;

  // The dominant band is computed once in spawnFromBands; reuse it so the HUD
  // highlight always matches the band the firing model selected.
  const dominantIdx = bandDominantIdx;

  const lines = frequencyRanges.map((r, i) => {
    const e = r.currentEnergy || 0;
    const thr = (r.threshold || 0) * THRESHOLD_SCALE;
    const ratio = thr > 0 ? e / thr : 0;
    const rgb = r.rgb;
    const colorCss = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;

    // Bar: energy as fraction of (2 × threshold). Threshold marker always at
    // char 6 (midpoint of 12) so bars past midpoint = above threshold = firing.
    let barFrac = ratio / 2;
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
    const ratioStr = "×" + ratio.toFixed(1);

    return `<div style="line-height:1.45;">`
      + `<span style="display:inline-block;min-width:78px;text-align:left;color:${colorCss};${nameWeight}">${r.name.toUpperCase()}</span>`
      + ` <span style="color:${colorCss};letter-spacing:0;">${bar}</span>`
      + ` <span style="color:#666;font-size:10px;">e=${e.toFixed(3)} ${ratioStr}</span>`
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
