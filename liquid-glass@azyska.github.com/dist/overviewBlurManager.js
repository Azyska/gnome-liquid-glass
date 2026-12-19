import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import { isActorValid } from './actors/lifecycle.js';

function clamp(v, min, max) {
    return Math.min(max, Math.max(min, v));
}

function hexToRgb(hex) {
    const m = /^#?([0-9a-fA-F]{6})$/.exec((hex || '').trim());
    if (!m)
        return [255, 255, 255];
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

// Blurs the current wallpaper behind GNOME Shell Overview.
// Safety/perf rules:
// - Never touch Main.overview state (no show/hide) and never modify Shell-owned actors.
// - Lazy-init: no blur actors/effects at login/startup; build only when overview is first shown.
// - Static blur only, small capped radius for iGPU.
// - Actors live behind overviewGroup content (index 0), reactive=false, hidden+disabled when overview is closed.
export class OverviewBlurManager {
    _settings;
    _logger;
    _settingsIds = [];
    _overviewSignals = [];
    _layoutSignals = [];
    _bgManager = null;
    _bgChangedId = 0;
    _actors = [];
    _built = false;
    _buildIdleId = 0;

    constructor(_settings, _logger) {
        this._settings = _settings;
        this._logger = _logger;
    }

    setup() {
        const watch = (key) => this._settingsIds.push(this._settings.connect(`changed::${key}`, () => this._onSettingsChanged()));
        watch('overview-blur-enabled');
        watch('overview-blur-sigma');
        watch('overview-blur-brightness');
        // Match top bar material settings so Overview glass stays consistent.
        watch('top-bar-blur-radius');
        watch('top-bar-tint-color');
        watch('top-bar-tint-strength');
        watch('top-bar-brightness');
        watch('top-bar-contrast');
        watch('top-bar-saturation');
        // Visibility only; no rebuild here (rebuild is deferred/lazy).
        try {
            this._overviewSignals.push(Main.overview.connect('showing', () => this._onShowing()));
        }
        catch (_e) { }
        try {
            this._overviewSignals.push(Main.overview.connect('hidden', () => this._onHidden()));
        }
        catch (_e) { }
        // Mark dirty on monitor changes; do not build while hidden.
        try {
            this._layoutSignals.push(Main.layoutManager.connect('monitors-changed', () => this._markDirty()));
        }
        catch (_e) { }
        // If Overview is already visible/animating when setup runs, build immediately.
        try {
            if (this._settings.get_boolean('overview-blur-enabled') && (Main.overview.visible || Main.overview.animationInProgress)) {
                this._rebuild();
                this._setActive(true);
                return;
            }
        }
        catch (_e) { }
        // Prebuild once after startup settles (setup is already deferred by extension).
        // Keeps blur actor attached/hidden so first Overview open has no white gap.
        this._scheduleBuildAndShow(false);
    }

    _onSettingsChanged() {
        if (!this._settings.get_boolean('overview-blur-enabled')) {
            this._clearBuildIdle();
            this._destroyActors();
            this._disconnectBg();
            return;
        }
        // Rebuild so top-bar material / blur settings stay in sync.
        this._markDirty();
        if (Main.overview.visible) {
            this._scheduleBuildAndShow(true);
        }
    }

    _markDirty() {
        this._clearBuildIdle();
        if (this._actors.length > 0 || this._built) {
            this._destroyActors();
        }
        this._built = false;
        // If overview is currently visible (e.g. monitor layout changed), rebuild lazily.
        if (Main.overview.visible && this._settings.get_boolean('overview-blur-enabled')) {
            this._scheduleBuildAndShow();
        }
    }

    _onShowing() {
        if (!this._settings.get_boolean('overview-blur-enabled'))
            return;
        if (this._built && this._actors.length > 0) {
            this._setActive(true);
            return;
        }
        // First show only: build once, keep attached, then only show/hide on next opens.
        try {
            if (!this._built)
                this._rebuild();
            this._setActive(!!Main.overview.visible);
        }
        catch (_e) {
            // Fallback to idle retry if sync build fails during animation.
            this._scheduleBuildAndShow(true);
        }
    }

    _onHidden() {
        this._clearBuildIdle();
        this._setActive(false);
    }

    _scheduleBuildAndShow(showWhenReady = true) {
        if (this._buildIdleId)
            return;
        this._buildIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._buildIdleId = 0;
            if (!this._settings.get_boolean('overview-blur-enabled'))
                return GLib.SOURCE_REMOVE;
            if (!this._built)
                this._rebuild();
            if (showWhenReady) {
                if (Main.overview.visible)
                    this._setActive(true);
            }
            else {
                // Prebuilt hidden/inactive for first real Overview open.
                this._setActive(!!Main.overview.visible);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearBuildIdle() {
        if (!this._buildIdleId)
            return;
        try {
            GLib.Source.remove(this._buildIdleId);
        }
        catch (_e) { }
        this._buildIdleId = 0;
    }

    _ensureBgManager() {
        // Reuse Shell-owned background managers only.
        if (this._bgManager)
            return;
        const existing = Main.layoutManager._bgManagers;
        if (Array.isArray(existing) && existing.length > 0) {
            this._bgManager = existing.find((m) => m?._monitorIndex === (Main.layoutManager.primaryIndex ?? 0)) ?? existing[0];
            if (!this._bgChangedId && typeof this._bgManager?.connect === 'function') {
                try {
                    this._bgChangedId = this._bgManager.connect('changed', () => this._onWallpaperChanged());
                }
                catch (_e) {
                    this._bgChangedId = 0;
                }
            }
        }
    }

    _onWallpaperChanged() {
        if (!this._settings.get_boolean('overview-blur-enabled'))
            return;
        // Rebuild only when needed (next show) or when currently visible.
        this._markDirty();
        if (Main.overview.visible)
            this._scheduleBuildAndShow();
    }

    _disconnectBg() {
        if (this._bgManager && this._bgChangedId) {
            try {
                this._bgManager.disconnect(this._bgChangedId);
            }
            catch (_e) { }
        }
        this._bgChangedId = 0;
        this._bgManager = null; // never destroy Shell-owned manager
    }

    _setActive(active) {
        for (const actor of this._actors) {
            if (!isActorValid(actor))
                continue;
            try {
                actor.reactive = false;
                const effect = actor.get_effect?.('liquid-glass-overview-blur');
                if (effect) {
                    effect.enabled = active;
                    actor.opacity = 255;
                    if (active) {
                        // Keep blur actor behind overview content but visible.
                        const parent = actor.get_parent?.();
                        if (parent) {
                            try {
                                parent.set_child_at_index?.(actor, 0);
                            }
                            catch (_e) { }
                        }
                        actor.show();
                    }
                    else {
                        actor.hide();
                    }
                }
                else {
                    // Tint overlay (no blur effect): keep above blur clone, below overview content.
                    if (active)
                        actor.show();
                    else
                        actor.hide();
                }
            }
            catch (_e) { }
        }
    }

    _overviewBackgroundParent() {
        // Must be behind all overview content. overviewGroup is the Shell-owned
        // container for overview layers; index 0 keeps us at the very back.
        const lm = Main.layoutManager;
        const parent = lm.overviewGroup ?? lm._overviewGroup ?? null;
        return isActorValid(parent) ? parent : null;
    }

    _rebuild() {
        if (this._built && this._actors.length > 0)
            return;
        this._destroyActors();
        this._ensureBgManager();
        if (!this._settings.get_boolean('overview-blur-enabled'))
            return;
        // Use same material settings as top bar for consistency (no hardcoded dark overlay).
        const sigma = clamp(this._settings.get_int('top-bar-blur-radius'), 0, 24);
        const brightness = clamp(this._settings.get_double('top-bar-brightness'), 0, 1);
        const tintStrength = clamp(this._settings.get_double('top-bar-tint-strength'), 0, 1);
        const [tr, tg, tb] = hexToRgb(this._settings.get_string('top-bar-tint-color'));
        // Read to keep parity with top bar material controls (Shell.BlurEffect has no contrast/saturation).
        void this._settings.get_double('top-bar-contrast');
        void this._settings.get_double('top-bar-saturation');
        const parent = this._overviewBackgroundParent();
        if (!parent)
            return;
        const monitors = Main.layoutManager.monitors ?? [];
        for (const monitor of monitors) {
            const actor = this._makeBlurActor(monitor.index ?? 0, monitor, sigma, brightness);
            if (!actor)
                continue;
            try {
                actor.set_position(monitor.x, monitor.y);
                actor.set_size(monitor.width, monitor.height);
                actor.reactive = false;
                actor.visible = true;
                actor.opacity = 255;
                actor.hide(); // hidden until _setActive(true)
                // Back-most layer in Shell overview group; never inside Main.overview._overview/controls.
                parent.insert_child_at_index(actor, 0);
                // Ensure it is actually attached at index 0 (defensive for different Shell actor APIs).
                try {
                    const children = parent.get_children?.() ?? [];
                    if (children[0] !== actor && parent.set_child_at_index) {
                        parent.set_child_at_index(actor, 0);
                    }
                }
                catch (_e) { }
                this._actors.push(actor);
                // Optional light tint layer using same top-bar tint settings (no dark dim overlay).
                if (tintStrength > 0.001) {
                    const tint = new Clutter.Actor({
                        x: monitor.x,
                        y: monitor.y,
                        width: monitor.width,
                        height: monitor.height,
                        reactive: false,
                        opacity: Math.round(clamp(tintStrength, 0, 0.35) * 255),
                    });
                    try {
                        tint.set_background_color?.(new Clutter.Color({ red: tr, green: tg, blue: tb, alpha: 255 }));
                    }
                    catch (_e) { }
                    tint.hide();
                    parent.insert_child_above(tint, actor);
                    this._actors.push(tint);
                }
            }
            catch (_e) {
                try {
                    actor.destroy();
                }
                catch (_e2) { }
            }
        }
        this._built = this._actors.length > 0;
    }

    _findBackgroundSource(monitorIndex) {
        const lm = Main.layoutManager;
        const bgManagers = lm._bgManagers;
        if (Array.isArray(bgManagers)) {
            const bgMgr = bgManagers.find((m) => m?._monitorIndex === monitorIndex) ?? bgManagers[0];
            const src = bgMgr?.backgroundActor ?? bgMgr?._backgroundActor ?? bgMgr?.background?._delegate;
            if (src && isActorValid(src))
                return src;
        }
        const group = lm._backgroundGroup;
        const children = group?.get_children?.() ?? [];
        for (const child of children) {
            if (!isActorValid(child))
                continue;
            const idx = child.monitorIndex ?? child._monitorIndex;
            if (idx === monitorIndex)
                return child;
            if (child.content?.monitor_index === monitorIndex)
                return child;
        }
        return children.find((c) => isActorValid(c)) ?? null;
    }

    _makeBlurActor(monitorIndex, monitor, sigma, brightness) {
        try {
            const source = this._findBackgroundSource(monitorIndex);
            if (source) {
                const clone = new Clutter.Clone({
                    source,
                    x: monitor.x,
                    y: monitor.y,
                    width: monitor.width,
                    height: monitor.height,
                    reactive: false,
                    opacity: 255,
                });
                clone.reactive = false;
                clone.hide();
                const effect = new Shell.BlurEffect({
                    radius: clamp(sigma, 0, 24),
                    brightness: clamp(brightness, 0, 1),
                    mode: Shell.BlurMode.ACTOR,
                });
                effect.enabled = false;
                clone.add_effect_with_name('liquid-glass-overview-blur', effect);
                return clone;
            }
        }
        catch (_e) {
            this._logger.warn(`[Liquid Glass] Overview blur clone failed: ${_e}`);
        }
        // Fallback: transparent placeholder only (no dark dim layer).
        try {
            const fallback = new Clutter.Actor({
                x: monitor.x, y: monitor.y, width: monitor.width, height: monitor.height,
                reactive: false,
                opacity: 0,
            });
            fallback.hide();
            return fallback;
        }
        catch (_e) {
            this._logger.warn(`[Liquid Glass] Overview blur fallback failed: ${_e}`);
            return null;
        }
    }

    _destroyActors() {
        for (const actor of this._actors) {
            try {
                if (isActorValid(actor)) {
                    actor.hide?.();
                    try {
                        const effect = actor.get_effect?.('liquid-glass-overview-blur');
                        if (effect)
                            effect.enabled = false;
                    }
                    catch (_e) { }
                    actor.clear_effects?.();
                    const parent = actor.get_parent?.();
                    if (parent) {
                        try {
                            parent.remove_child(actor);
                        }
                        catch (_e) { }
                    }
                    actor.destroy();
                }
            }
            catch (_e) { }
        }
        this._actors = [];
        this._built = false;
    }

    cleanup() {
        this._clearBuildIdle();
        this._destroyActors();
        this._disconnectBg();
        for (const id of this._overviewSignals) {
            try {
                Main.overview.disconnect(id);
            }
            catch (_e) { }
        }
        this._overviewSignals = [];
        for (const id of this._layoutSignals) {
            try {
                Main.layoutManager.disconnect(id);
            }
            catch (_e) { }
        }
        this._layoutSignals = [];
        for (const id of this._settingsIds) {
            try {
                this._settings.disconnect(id);
            }
            catch (_e) { }
        }
        this._settingsIds = [];
    }
}
