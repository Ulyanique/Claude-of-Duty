import { Engine } from './core/engine.js';
import { createConfig } from './core/config.js';

import { RenderSystem } from './render/index.js';
import { MaterialSystem } from './materials/index.js';
import { SkySystem } from './sky/index.js';
import { WorldSystem } from './world/index.js';
import { PhysicsSystem } from './physics/index.js';
import { PlayerSystem } from './player/index.js';
import { WeaponSystem } from './weapons/index.js';
import { FxSystem } from './fx/index.js';
import { AiSystem } from './ai/index.js';
import { UiSystem } from './ui/index.js';
import { AudioSystem } from './audio/index.js';

import { installShotApi } from './dev/shots.js';
import { prewarm } from './core/prewarm.js';
import {
  loadSettings,
  hasStoredSettings,
  detectQualityPreset,
  SETTINGS_DEFAULTS,
} from './core/settings.js';

const params = new URLSearchParams(location.search);
const capture = params.get('capture') === '1';
// Deterministic shutter for the pixel gate: the engine does not schedule its own
// frames, the driver advances exactly N of them through window.__PUMP__. Opt-in,
// because tools that measure real frame pacing (tools/perf.mjs) need the loop to
// free-run. See the long comment in src/dev/shots.js.
const lockstep = capture && params.get('lockstep') === '1';

// Persisted player settings (menu sliders, quality preset). Capture runs never
// read or write them: a stored preset must not be able to change a baseline.
const saved = capture ? SETTINGS_DEFAULTS : loadSettings();

// First run (nothing stored): start from a preset the machine can actually
// drive instead of assuming `ultra`. A stored choice always wins, and `?q=`
// overrides everything (the capture harness and tools rely on that).
if (!capture && !params.get('q') && !hasStoredSettings()) {
  saved.quality = detectQualityPreset();
}

const config = createConfig({
  quality: params.get('q') ?? saved.quality,
  fov: saved.fov,
  sensitivity: saved.sensitivity,
  invertY: saved.invertY,
  masterVolume: saved.masterVolume,
  weaponsVolume: saved.weaponsVolume,
  foleyVolume: saved.foleyVolume,
  ambienceVolume: saved.ambienceVolume,
  deterministic: capture,
});
window.__SETTINGS__ = saved;

const canvas = document.getElementById('game');

const engine = new Engine({ canvas, config });

// Registration order is irrelevant — Registry topo-sorts on static deps.
engine
  .add(RenderSystem)
  .add(MaterialSystem)
  .add(SkySystem)
  .add(WorldSystem)
  .add(PhysicsSystem)
  .add(PlayerSystem)
  .add(WeaponSystem)
  .add(FxSystem)
  .add(AiSystem)
  .add(UiSystem)
  .add(AudioSystem);

// Boot screen (index.html, hidden in capture runs). Everything here is
// generated procedurally, so a first load spends tens of seconds before the
// first frame — report progress rather than sit on a black canvas.
const boot = capture ? null : window.__BOOT__ ?? null;
const bootProgress = (t, label) => {
  try {
    boot?.progress?.(t, label);
  } catch {
    /* cosmetic */
  }
};
const INIT_STEPS = [
  'RENDERING PIPELINE',
  'MATERIALS',
  'SKY',
  'WORLD',
  'PHYSICS',
  'PLAYER',
  'WEAPONS',
  'EFFECTS',
  'AI',
  'HUD',
  'AUDIO',
];

try {
  await engine.init((i, n, id) => {
    const t = n > 0 ? i / n : 0;
    bootProgress(t * 0.55, INIT_STEPS[Math.min(i, INIT_STEPS.length - 1)] ?? String(id).toUpperCase());
  });
} catch (err) {
  console.error('[boot] init failed', err);
  try {
    boot?.fail?.(err?.stack ?? err?.message ?? err);
  } catch {
    /* ignore */
  }
  document.body.insertAdjacentHTML(
    'beforeend',
    `<pre style="position:fixed;inset:0;padding:2rem;color:#f66;background:#000;
       font:12px/1.5 ui-monospace,monospace;overflow:auto;z-index:9999;white-space:pre-wrap">
BOOT FAILURE\n\n${err.stack ?? err.message}</pre>`
  );
  throw err;
}

const shotApi = installShotApi(engine, { capture, lockstep });

// Compile every shader permutation before the frame loop starts. Measured: without
// this, 86 programs compile lazily during play, up to 30 on one frame, producing
// 3.1-3.9 SECOND stalls. See src/core/prewarm.js.
//
// ON BY DEFAULT since the capture path was made frame-deterministic; opt out with
// `?prewarm=0`. It is now PROVEN pixel-neutral: `tools/baseline.mjs` with
// `--query=prewarm=0` vs `--query=prewarm=1` reports identical:true on all 11
// shots (0 changed pixels, maxDelta 0). The two things that previously made the
// ~1.4 s pre-warm spend look like a visual change were both boot-duration
// couplings OUTSIDE the subsystems: (1) the shutter frame index was latency-bound
// because the engine kept stepping through the driver's round trips — fixed by
// lockstep in src/dev/shots.js; (2) `will-change: transform` on the compass strip
// cached a composited-layer raster taken at a wall-clock-dependent moment — fixed
// in src/ui/style.js.
const warmup =
  params.get('prewarm') === '0'
    ? { ok: false, reason: 'disabled by ?prewarm=0' }
    : await prewarm(engine, {
        onProgress: (p) => bootProgress(0.55 + 0.43 * p, 'COMPILING SHADERS'),
      });
console.info('[boot] prewarm', warmup);
window.__PREWARM__ = warmup;

// Push the persisted mix into the audio graph. The graph itself is only built
// on the first user gesture, so `AudioSystem` remembers values set before it
// starts and applies them when it does.
if (!capture) {
  const audio = engine.ctx.peek('audio');
  audio?.setMasterVolume?.(saved.masterVolume);
  audio?.setBusVolume?.('weapons', saved.weaponsVolume);
  audio?.setBusVolume?.('foley', saved.foleyVolume);
  audio?.setBusVolume?.('ambience', saved.ambienceVolume);
}

engine.start();

// Capture harness handshake: only flag ready once a frame has actually landed.
//
// BOOT_FRAMES is deliberately a frame COUNT, not a rAF race. In lockstep mode the
// engine has no loop of its own, so we hand-pump exactly this many frames and only
// then raise __READY__; the shot is therefore always applied at engine frame 3, no
// matter how long boot (or pre-warm) took in wall-clock terms.
const BOOT_FRAMES = 3;
if (lockstep) {
  await shotApi.pump(BOOT_FRAMES);
  window.__READY__ = true;
} else {
  let warm = 0;
  const readyProbe = () => {
    if (++warm >= BOOT_FRAMES) {
      window.__READY__ = true;
      // First real frames have landed: hand over from the boot screen. One
      // rAF more so the frame that finally draws is already presented.
      requestAnimationFrame(() => {
        try {
          boot?.done?.();
        } catch {
          /* ignore */
        }
      });
      return;
    }
    requestAnimationFrame(readyProbe);
  };
  requestAnimationFrame(readyProbe);
}

if (boot && !lockstep) bootProgress(0.98, 'STARTING');

window.__ENGINE__ = engine;

if (import.meta.hot) {
  import.meta.hot.dispose(() => engine.dispose());
}
