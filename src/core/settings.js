/**
 * Persisted player settings.
 *
 * One small localStorage-backed store shared by `main.js` (load at boot) and
 * the pause menu (write on change). Everything is validated on the way in and
 * on the way out: a corrupt or hand-edited entry must never be able to put
 * `config` into a state a subsystem cannot handle, and a storage that throws
 * (private mode, file://, disabled cookies) must never break boot.
 *
 * Volume keys are *multipliers* (1 = the mix as authored); `audio` owns the
 * mapping onto its buses, this module only stores the numbers.
 */

import { DEFAULTS, QUALITY_PRESETS } from './config.js';

export const SETTINGS_KEY = 'claude-of-duty.settings.v1';

/** Audio mix multipliers — the only keys that are applied through `audio`. */
export const VOLUME_KEYS = ['masterVolume', 'weaponsVolume', 'foleyVolume', 'ambienceVolume'];

/** Defaults for everything that is persisted. Mirrors `DEFAULTS` + neutral mix. */
export const SETTINGS_DEFAULTS = Object.freeze({
  quality: DEFAULTS.quality,
  sensitivity: DEFAULTS.sensitivity,
  fov: DEFAULTS.fov,
  invertY: DEFAULTS.invertY,
  masterVolume: DEFAULTS.masterVolume,
  weaponsVolume: DEFAULTS.weaponsVolume,
  foleyVolume: DEFAULTS.foleyVolume,
  ambienceVolume: DEFAULTS.ambienceVolume,
});

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** Per-key validators. Return `undefined` to reject a value. */
const RULES = {
  quality: (v) => (typeof v === 'string' && Object.prototype.hasOwnProperty.call(QUALITY_PRESETS, v) ? v : undefined),
  sensitivity: (v) => {
    const n = num(v);
    return n === undefined ? undefined : clamp(n, 0.0004, 0.012);
  },
  fov: (v) => {
    const n = num(v);
    return n === undefined ? undefined : Math.round(clamp(n, 65, 120));
  },
  invertY: (v) => (typeof v === 'boolean' ? v : undefined),
  masterVolume: (v) => {
    const n = num(v);
    return n === undefined ? undefined : clamp(n, 0, 1);
  },
  weaponsVolume: (v) => {
    const n = num(v);
    return n === undefined ? undefined : clamp(n, 0, 1);
  },
  foleyVolume: (v) => {
    const n = num(v);
    return n === undefined ? undefined : clamp(n, 0, 1);
  },
  ambienceVolume: (v) => {
    const n = num(v);
    return n === undefined ? undefined : clamp(n, 0, 1);
  },
};

/**
 * Return a clean settings object: every known key present, every unknown key
 * and every invalid value dropped. Never throws.
 */
export function sanitizeSettings(raw) {
  const out = { ...SETTINGS_DEFAULTS };
  if (!raw || typeof raw !== 'object') return out;
  for (const key in RULES) {
    if (!(key in raw)) continue;
    const v = RULES[key](raw[key]);
    if (v !== undefined) out[key] = v;
  }
  return out;
}

function storage() {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage;
  } catch {
    return null;
  }
}

/** True when a readable, parsed settings object is stored (not corrupt). */
export function hasStoredSettings() {
  const s = storage();
  if (!s) return false;
  try {
    const v = JSON.parse(s.getItem(SETTINGS_KEY) ?? 'null');
    return !!v && typeof v === 'object';
  } catch {
    return false;
  }
}

/**
 * Pick a first-run quality preset from what the browser can tell us about the
 * GPU. Defaulting everyone to `ultra` (4096 CSM, SSR, TAA, GTAO, volumetrics,
 * motion blur at DPR 1.5) meant a first-time visitor on a laptop watched a
 * slideshow before they ever found the menu. Without a stored choice this is
 * only a starting point — the menu's Graphics Preset row overrides it, and the
 * dynamic-resolution scaler in `render` adapts on top of it.
 */
export function detectQualityPreset() {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    if (!gl) return 'low';
    gl.getExtension?.('WEBGL_lose_context')?.loseContext?.();
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const name = String(
      (ext && gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) || gl.getParameter(gl.RENDERER) || ''
    ).toLowerCase();
    const cores = Number(globalThis.navigator?.hardwareConcurrency) || 4;
    const mem = Number(globalThis.navigator?.deviceMemory) || 8;
    // Software rasterisers (SwiftShader, llvmpipe, remote desktops) — every
    // pixel is CPU work.
    if (/swiftshader|llvmpipe|software|basic render/.test(name)) return 'low';
    // Mobile-class GPUs and very small machines.
    if (/mali|adreno|powervr|videocore|apple gpu/.test(name) || cores <= 2 || mem <= 2) return 'low';
    if (cores <= 4 || mem <= 4) return 'medium';
    return 'high';
  } catch {
    return 'medium';
  }
}

/** Read persisted settings. Missing / corrupt storage yields the defaults. */
export function loadSettings() {
  const s = storage();
  if (!s) return { ...SETTINGS_DEFAULTS };
  try {
    const text = s.getItem(SETTINGS_KEY);
    if (!text) return { ...SETTINGS_DEFAULTS };
    return sanitizeSettings(JSON.parse(text));
  } catch {
    return { ...SETTINGS_DEFAULTS };
  }
}

/** Merge `patch` over what is stored, validate, persist. Returns the result. */
export function saveSettings(patch) {
  const merged = { ...loadSettings(), ...(patch ?? {}) };
  const clean = sanitizeSettings(merged);
  const s = storage();
  if (s) {
    try {
      s.setItem(SETTINGS_KEY, JSON.stringify(clean));
    } catch {
      /* quota / private mode — settings simply do not persist */
    }
  }
  return clean;
}

/** Forget everything that was stored. */
export function resetSettings() {
  const s = storage();
  if (s) {
    try {
      s.removeItem(SETTINGS_KEY);
    } catch {
      /* nothing to do */
    }
  }
  return { ...SETTINGS_DEFAULTS };
}
