import { el, setText, setStyle, setClass, clamp, damp, ease } from './util.js';
import { saveSettings, resetSettings } from '../core/settings.js';

const PRESETS = ['low', 'medium', 'high', 'ultra'];
const VOLUME_BUS = { masterVolume: 'master', weaponsVolume: 'weapons', foleyVolume: 'foley', ambienceVolume: 'ambience' };

/**
 * Pause / settings menu.
 *
 * Wired into `ctx.config`, the audio mix and `localStorage` (via
 * `src/core/settings.js`):
 *   - quality segments  `config.setQuality` + `ui:quality`. Every render pass
 *                       reads `config.q` at init, so a different preset is
 *                       persisted and the page reloads on it (the only switch
 *                       that is known to be consistent across CSM / TAA / SSR /
 *                       volumetrics / particle budgets). Capture runs apply it
 *                       to `config` only — no storage, no reload.
 *   - sliders           sensitivity and FOV write `config` live; volumes go
 *                       through `audio.setMasterVolume` / `audio.setBusVolume`
 *                       (the audio graph remembers values set before it starts).
 *   - every change      is persisted and announced: `ui:sensitivity`,
 *                       `ui:fov`, `ui:setting {key, value}`, `ui:quality`.
 *
 * Accessibility: a modal dialog (`role="dialog"`, `aria-modal`), labelled
 * controls, a visible keyboard focus ring, focus moves to Resume on open and
 * Tab is trapped inside the panel while it is open. Keys are handled by the
 * browser for focused controls (see `Input._onKeyDown`).
 */
export class PauseMenu {
  constructor(parent, ctx) {
    this.ctx = ctx;
    /** Preset the page booted with — the menu only reloads when it changes. */
    this.bootQuality = ctx.config.quality;
    this._reloadPending = false;

    this.root = el('div', 'ow-menu', parent);
    this.root.setAttribute('role', 'dialog');
    this.root.setAttribute('aria-modal', 'true');
    this.root.setAttribute('aria-labelledby', 'ow-menu-title');
    this.inner = el('div', 'ow-menu-inner', this.root);

    const h = el('h1', null, this.inner, 'PAUSED');
    h.id = 'ow-menu-title';
    el('div', 'sub', this.inner, 'CLAUDE OF DUTY — TACTICAL OPERATIONS');
    el('div', 'rule', this.inner);

    this.rows = el('div', 'ow-rows', this.inner);

    // ---- graphics --------------------------------------------------------
    this.qBtns = [];
    const qRow = this._row('Graphics Preset');
    const seg = el('div', 'ow-seg', qRow);
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', 'Graphics preset');
    for (const p of PRESETS) {
      const b = el('button', null, seg, p);
      b.type = 'button';
      b.setAttribute('aria-pressed', 'false');
      b.addEventListener('click', () => this.setQuality(p));
      this.qBtns.push(b);
    }
    this.qNote = el('div', 'ow-menu-note', this.inner, '');

    // ---- field of view ---------------------------------------------------
    this.fov = this._slider(
      'Field Of View', 65, 120, 1,
      (v) => String(v | 0),
      (v) => {
        this.ctx.config.fov = v;
        const cam = this.ctx.camera;
        if (cam) cam.fov = v; // the camera rig re-applies the FOV next frame
        this._persist({ fov: v });
        this.ctx.events.emit('ui:fov', { value: v });
      }
    );

    // ---- sensitivity -----------------------------------------------------
    this.sens = this._slider(
      'Mouse Sensitivity', 0.2, 3.0, 0.01,
      (v) => v.toFixed(2),
      (v) => {
        const s = 0.0022 * v;
        this.ctx.config.sensitivity = s;
        this._persist({ sensitivity: s });
        this.ctx.events.emit('ui:sensitivity', { value: s, multiplier: v });
      }
    );

    // ---- invert look -----------------------------------------------------
    const invRow = this._row('Invert Look');
    const invSeg = el('div', 'ow-seg', invRow);
    invSeg.setAttribute('role', 'group');
    invSeg.setAttribute('aria-label', 'Invert look');
    this.invBtns = [];
    for (const [label, val] of [
      ['off', false],
      ['on', true],
    ]) {
      const b = el('button', null, invSeg, label);
      b.type = 'button';
      b.setAttribute('aria-pressed', 'false');
      b.addEventListener('click', () => {
        this.ctx.config.invertY = val;
        this._persist({ invertY: val });
        this.ctx.events.emit('ui:setting', { key: 'invertY', value: val });
        this.syncFromConfig();
      });
      this.invBtns.push([b, val]);
    }

    // ---- audio -----------------------------------------------------------
    el('div', 'ow-menu-sec', this.inner, 'Audio');
    this.master = this._volume('Master Volume', 'masterVolume');
    this.weaponsVol = this._volume('Weapons', 'weaponsVolume');
    this.foleyVol = this._volume('Effects', 'foleyVolume');
    this.ambienceVol = this._volume('Ambience', 'ambienceVolume');

    // ---- buttons ---------------------------------------------------------
    const btns = el('div', 'ow-btns', this.inner);
    this.resumeBtn = el('button', 'ow-btn primary', btns, 'Resume');
    this.resumeBtn.type = 'button';
    this.resumeBtn.addEventListener('click', () => this.close());
    this.defaultsBtn = el('button', 'ow-btn', btns, 'Defaults');
    this.defaultsBtn.type = 'button';
    this.defaultsBtn.addEventListener('click', () => this.resetDefaults());
    el('div', 'hint', this.inner, 'ESC RESUME · WASD MOVE · SHIFT SPRINT · R RELOAD · F USE');

    this.open = false;
    this.shown = 0;
    setStyle(this.root, 'display', 'none');
    setStyle(this.root, 'cursor', 'default');
    this.root.setAttribute('aria-hidden', 'true');

    // Keep Tab inside the dialog while it is open.
    this._onKeyDown = (e) => {
      if (!this.open || e.key !== 'Tab') return;
      const items = this._focusables();
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || !this.root.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !this.root.contains(active))) {
        e.preventDefault();
        first.focus();
      }
    };
    this.root.addEventListener('keydown', this._onKeyDown);

    this.syncFromConfig();
  }

  _focusables() {
    return [...this.root.querySelectorAll('button, input')].filter(
      (n) => !n.disabled && n.offsetParent !== null
    );
  }

  _row(name) {
    const r = el('div', 'ow-row', this.rows);
    el('div', 'name', r, name.toUpperCase());
    return r;
  }

  /**
   * A labelled range control. `fmt(v)` produces the readout; `onChange(v)` is
   * only called for user input and explicit commits, never for the silent
   * `set()` used to mirror `config` into the widget (which must not echo
   * events or write storage on every menu open).
   */
  _slider(name, min, max, step, fmt, onChange) {
    const row = this._row(name);
    const wrap = el('div', 'ow-slider', row);
    el('div', 'track', wrap);
    const fill = el('div', 'fill', wrap);
    const knob = el('div', 'knob', wrap);
    const input = el('input', null, wrap);
    input.type = 'range';
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    input.setAttribute('aria-label', name);
    const val = el('div', 'val', row, '');

    const paint = (v, fire) => {
      const t = (v - min) / (max - min);
      setStyle(fill, 'width', (t * 100).toFixed(2) + '%');
      setStyle(knob, 'left', (t * 100).toFixed(2) + '%');
      setText(val, fmt(v) ?? String(v));
      input.setAttribute('aria-valuetext', val._owText ?? String(v));
      if (fire) onChange(v);
    };
    input.addEventListener('input', () => paint(parseFloat(input.value), true));
    return {
      input,
      /** Mirror a value into the widget without firing onChange. */
      set: (v) => {
        const c = clamp(v, min, max);
        input.value = String(c);
        paint(c, false);
      },
      /** Programmatic change that runs the full onChange path. */
      commit: (v) => {
        const c = clamp(v, min, max);
        input.value = String(c);
        paint(c, true);
      },
    };
  }

  _volume(name, key) {
    return this._slider(
      name, 0, 100, 1,
      (v) => Math.round(v) + '%',
      (v) => {
        const value = v / 100;
        this.ctx.config[key] = value;
        this._applyVolume(key, value);
        this._persist({ [key]: value });
        this.ctx.events.emit('ui:setting', { key, value });
      }
    );
  }

  _applyVolume(key, value) {
    const audio = this.ctx.peek('audio');
    if (!audio) return;
    if (key === 'masterVolume') audio.setMasterVolume?.(value);
    else audio.setBusVolume?.(VOLUME_BUS[key], value);
  }

  /** Write through to localStorage. Capture runs stay side-effect free. */
  _persist(patch) {
    if (this.ctx.config.deterministic) return;
    saveSettings(patch);
  }

  setQuality(name) {
    if (!PRESETS.includes(name)) return;
    const cfg = this.ctx.config;
    const changed = name !== cfg.quality;
    try {
      cfg.setQuality(name);
      this._persist({ quality: name });
      this.ctx.events.emit('ui:quality', { quality: name });
    } catch (err) {
      console.warn('[ui] quality switch failed', err);
    }
    this.syncFromConfig();
    if (!changed || cfg.deterministic) return;

    // Every pass reads config.q at init, so a different preset needs a fresh
    // page. It is persisted above, so the reload boots straight into it.
    // Switching back to the boot preset cancels a pending reload.
    if (name === this.bootQuality) {
      this._reloadPending = false;
      setText(this.qNote, '');
      return;
    }
    this._reloadPending = true;
    setText(this.qNote, 'APPLYING GRAPHICS PRESET — RELOADING…');
    // Two frames so the note paints before the page goes away.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (!this._reloadPending) return;
        const url = new URL(location.href);
        // `?q=` wins over the stored setting at boot, so drop it.
        url.searchParams.delete('q');
        location.replace(url.toString());
      })
    );
  }

  resetDefaults() {
    const cfg = this.ctx.config;
    this.sens.commit(1);
    this.fov.commit(80);
    cfg.invertY = false;
    this.master.commit(100);
    this.weaponsVol.commit(100);
    this.foleyVol.commit(100);
    this.ambienceVol.commit(100);
    if (!cfg.deterministic) resetSettings();
    this.ctx.events.emit('ui:setting', { key: 'invertY', value: false });
    this.setQuality('ultra');
    this.syncFromConfig();
  }

  syncFromConfig() {
    const cfg = this.ctx.config;
    for (let i = 0; i < this.qBtns.length; i++) {
      const on = PRESETS[i] === cfg.quality;
      setClass(this.qBtns[i], 'on', on);
      this.qBtns[i].setAttribute('aria-pressed', String(on));
    }
    for (const [b, v] of this.invBtns) {
      const on = !!cfg.invertY === v;
      setClass(b, 'on', on);
      b.setAttribute('aria-pressed', String(on));
    }
    this.sens?.set((cfg.sensitivity ?? 0.0022) / 0.0022);
    this.fov?.set(cfg.fov ?? 80);
    this.master?.set((cfg.masterVolume ?? 1) * 100);
    this.weaponsVol?.set((cfg.weaponsVolume ?? 1) * 100);
    this.foleyVol?.set((cfg.foleyVolume ?? 1) * 100);
    this.ambienceVol?.set((cfg.ambienceVolume ?? 1) * 100);
  }

  toggle() {
    this.open ? this.close() : this.show();
  }

  show() {
    if (this.open) return;
    this.open = true;
    this.syncFromConfig();
    setStyle(this.root, 'display', '');
    this.root.removeAttribute('aria-hidden');
    document.exitPointerLock?.();
    const t = this.ctx.time;
    if (t) {
      this._prevScale = t.scale;
      t.scale = 0;
    }
    // Freeze the input layer, not just player control: otherwise clicking a
    // menu button also pulls the trigger (`weapons` reads `input.frozen`).
    const input = this.ctx.input;
    if (input) {
      this._prevFrozen = input.frozen;
      input.frozen = true;
    }
    this.ctx.peek('player')?.setControlEnabled?.(false);
    this.ctx.events.emit('ui:pause', { paused: true });
    // Move focus into the dialog so keyboard users land on Resume.
    try {
      this.resumeBtn.focus({ preventScroll: true });
    } catch {
      /* focus is best-effort */
    }
  }

  close() {
    if (!this.open) return;
    this.open = false;
    this.root.setAttribute('aria-hidden', 'true');
    this._reloadPending = false;
    setText(this.qNote, '');
    const t = this.ctx.time;
    if (t) t.scale = this._prevScale ?? 1;
    const input = this.ctx.input;
    if (input) input.frozen = this._prevFrozen ?? false;
    this._prevFrozen = undefined;
    // Restore the player's *intent* to have control. While dead that is still
    // gated off inside the player system (which re-enables it on respawn), so
    // closing the menu mid-death can no longer leave control permanently off.
    this.ctx.peek('player')?.setControlEnabled?.(true);
    if (document.activeElement && this.root.contains(document.activeElement)) {
      document.activeElement.blur?.();
    }
    input?.requestPointerLock?.();
    this.ctx.events.emit('ui:pause', { paused: false });
  }

  /** Driven with unscaled time so the fade still runs while the game is frozen. */
  update(rawDt) {
    this.shown = damp(this.shown, this.open ? 1 : 0, 14, rawDt);
    if (this.shown < 0.004 && !this.open) {
      setStyle(this.root, 'display', 'none');
      setStyle(this.root, 'pointer-events', 'none');
      return;
    }
    setStyle(this.root, 'display', '');
    setStyle(this.root, 'pointer-events', this.open ? 'auto' : 'none');
    setStyle(this.root, 'opacity', ease.outQuad(this.shown).toFixed(3));
  }

  dispose() {
    this.root.removeEventListener('keydown', this._onKeyDown);
    this.root.remove();
  }
}
