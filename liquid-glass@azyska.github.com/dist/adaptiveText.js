import GLib from 'gi://GLib';
import St from 'gi://St';
import { StageContrastSampler, AdaptiveContrastConfig } from './contrastSampler.js';
import { adaptiveColorTweener, hexToRgb, resolveCrossFade } from './animation/colors.js';
import { isActorValid } from './actors/lifecycle.js';
const COLOR_TWEEN_MS = 380;

/**
 * Keeps the labels and icons under `roots` readable on their glass: every
 * `intervalMs` it measures what is behind them and colors them light or
 * dark. For surfaces that stay on screen (the top bar, desktop widgets,
 * the launcher); a measurement is skipped while nothing behind them was
 * repainted.
 */
export class AdaptiveTextColor {
    _roots;
    _glasses;
    _logger;
    _label;
    _options;
    _sampler = new StageContrastSampler();
    _config = { ...AdaptiveContrastConfig, enabled: true, samplePerElement: false };
    _timerId = 0;
    _queuedUpdate = 0;
    _inFlight = false;
    _first = true;
    _paused = false;
    // colorFor() calls still measuring; the periodic measurement waits for them.
    _pending = 0;
    // Each colored actor's own inline style, put back by clear().
    _styled = new Map();

    constructor(_roots, _glasses, _logger, _label, _options = {}) {
        this._roots = _roots;
        this._glasses = _glasses;
        this._logger = _logger;
        this._label = _label;
        this._options = _options;
    }

    /**
     * @param preferredMinContrast When above 0, `preference` is kept while it
     *   reads at least this well; see AdaptiveContrastConfig.
     */
    start(intervalMs, preference, preferredMinContrast = 0) {
        this._config.sampleIntervalMs = intervalMs;
        this._config.preference = preference;
        this._config.preferredMinContrast = preferredMinContrast;
        this.stop();
        this._first = true;
        this._sampler.reset();
        this._syncPauseState();
        this.update();
        this._timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(100, intervalMs), () => {
            this.update();
            return GLib.SOURCE_CONTINUE;
        });
    }

    stop() {
        if (this._timerId) {
            GLib.Source.remove(this._timerId);
            this._timerId = 0;
        }
        if (this._queuedUpdate) {
            GLib.Source.remove(this._queuedUpdate);
            this._queuedUpdate = 0;
        }
        // No style writes may outlive a stopped adaptive-color instance.
        for (const actor of this._styled.keys())
            adaptiveColorTweener.cancel(actor);
        this._paused = false;
    }

    /**
     * Applies the current `paused` callback immediately. A pause cancels active
     * tweens (so a menu click cannot be followed by per-frame set_style calls);
     * a resume rewrites each actor's final color once.
     */
    _syncPauseState() {
        const paused = !!this._options.paused?.();
        if (paused === this._paused)
            return;
        this._paused = paused;
        if (paused) {
            for (const actor of this._styled.keys())
                adaptiveColorTweener.cancel(actor);
            return;
        }
        const batch = GLib.get_monotonic_time();
        // _apply() already skips actors whose final style is still in place, so the
        // resume writes only what a cancelled tween actually left incomplete.
        for (const [actor, entry] of this._styled)
            this._apply(actor, entry.color, true, batch);
    }

    // Measures again at the next update, for a surface whose content changed.
    invalidate() {
        this._sampler.invalidate();
    }

    // True while any of this surface's text actors are being recolored. Layouts
    // that derive geometry from those actors can hold their last stable bounds.
    isAnimating() {
        for (const actor of this._styled.keys()) {
            if (adaptiveColorTweener.isAnimating(actor))
                return true;
        }
        return false;
    }

    update() {
        this._syncPauseState();
        if (this._pending > 0 || this._options.held?.() || this._paused)
            return;
        if (this._inFlight) {
            // Don't block forever on overlapping timer/update calls; queue one retry.
            if (this._queuedUpdate)
                return;
            this._queuedUpdate = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                this._queuedUpdate = 0;
                this.update();
                return GLib.SOURCE_REMOVE;
            });
            return;
        }
        const targets = [];
        for (const root of this._roots()) {
            if (!isActorValid(root))
                continue;
            // Include root (panel box / status indicators box) so CSS inheritance applies broadly.
            targets.push(root);
            if (!this._options.ownColor)
                collectText(root, targets);
        }
        const uniq = [];
        const seen = new Set();
        for (const t of targets) {
            if (!t || seen.has(t))
                continue;
            seen.add(t);
            uniq.push(t);
        }
        if (uniq.length === 0) {
            return;
        }
        this._inFlight = true;
        const skip = this._first;
        this._first = false;
        const glasses = () => this._glasses().filter(g => g.mapped);
        this._sampler.chooseColorsForActors(uniq, this._config, null, () => glasses().reduce((sum, g) => sum + (g.paintCount ?? NaN), 0), glasses)
            .then(colors => {
            this._syncPauseState();
            if (this._paused)
                return;
            const batch = GLib.get_monotonic_time();
            for (const [actor, color] of colors)
                this._apply(actor, color, skip, batch);
            // Fallback: if sampling failed/no result and nothing applied yet, avoid staying stuck on default white.
            // For auto/unknown, prefer dark text as a safer default for bright wallpapers/sky (reported case).
            if (colors.size === 0 && this._styled.size === 0) {
                const pref = this._config.preference ?? 'auto';
                const fallback = pref === 'light' ? this._config.lightTextColor : this._config.darkTextColor;
                for (const actor of uniq)
                    this._apply(actor, fallback, true, batch);
            }
        })
            .catch(e => this._logger.error(`[Liquid Glass] ${this._label} text color update failed: ${e}`))
            .finally(() => { this._inFlight = false; });
    }

    /**
     * Colors the roots at once, without a tween, for what is behind `rect` (stage coordinates): for a surface with
     * ownColor about to take that size, whose new part has no glass under it yet. Does nothing unless started.
     */
    colorFor(rect) {
        if (!this._timerId)
            return;
        this._syncPauseState();
        if (this._paused)
            return;
        this._pending++;
        this._sampler.chooseColorFor(rect, this._config, this._glasses())
            .then(color => {
            this._syncPauseState();
            if (!color || this._paused)
                return;
            const batch = GLib.get_monotonic_time();
            for (const root of this._roots())
                this._apply(root, color, true, batch);
        })
            .catch(e => this._logger.error(`[Liquid Glass] ${this._label} text color update failed: ${e}`))
            .finally(() => { this._pending--; });
    }

    _apply(actor, color, skip, batch) {
        if (!(actor instanceof St.Widget) || !isActorValid(actor))
            return;
        let entry = this._styled.get(actor);
        if (!entry) {
            entry = { style: actor.get_style() ?? '', destroyId: 0, color: '' };
            entry.destroyId = actor.connect('destroy', () => {
                adaptiveColorTweener.cancel(actor);
                this._styled.delete(actor);
            });
            this._styled.set(actor, entry);
        }
        // A style that went back to the actor's own was reset by someone else; the color is put on again.
        const currentStyle = actor.get_style() ?? '';
        const reset = entry.color !== '' && currentStyle === entry.style && !adaptiveColorTweener.isAnimating(actor);
        const own = entry.style.trim();
        const prefix = own ? `${own.replace(/;$/, '')}; ` : '';
        // Expose readable contrast classes for CSS overrides (top bar/icons/labels).
        const dark = color.toLowerCase() === (this._config.darkTextColor || '#1a1a1a').toLowerCase();
        const targetClass = dark ? 'liquid-glass-text-dark' : 'liquid-glass-text-light';
        const otherClass = dark ? 'liquid-glass-text-light' : 'liquid-glass-text-dark';
        const rgb = hexToRgb(color);
        const desiredInline = `${prefix}color: rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 1.000) !important; -st-icon-style: symbolic; -st-icon-foreground-color: rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 1.000) !important;`;
        const hasTargetClass = actor.has_style_class_name?.(targetClass);
        const hasOtherClass = actor.has_style_class_name?.(otherClass);
        // Skip redundant rewrites to avoid repaint/flicker when nothing changed.
        if (entry.color === color && !reset && hasTargetClass && !hasOtherClass &&
            (currentStyle === desiredInline || currentStyle === entry.colorStyleCache)) {
            return;
        }
        entry.color = color;
        if (hasOtherClass)
            actor.remove_style_class_name(otherClass);
        if (!hasTargetClass)
            actor.add_style_class_name(targetClass);
        const apply = (r, g, b, a) => {
            if (this._paused)
                return;
            const rgba = `rgba(${r}, ${g}, ${b}, ${a.toFixed(3)})`;
            const style = `${prefix}color: ${rgba} !important; -st-icon-style: symbolic; -st-icon-foreground-color: ${rgba} !important;`;
            entry.colorStyleCache = style;
            actor.set_style(style);
        };
        const target = hexToRgb(color);
        if (skip) {
            adaptiveColorTweener.cancel(actor);
            apply(target.r, target.g, target.b, 1);
            return;
        }
        const start = actor.get_theme_node().get_foreground_color();
        const startRgb = { r: start.red, g: start.green, b: start.blue };
        adaptiveColorTweener.add(actor, {
            startRgb, startAlpha: start.alpha / 255,
            targetRgb: target, targetAlpha: 1,
            crossFade: resolveCrossFade(startRgb, target),
            durationMs: COLOR_TWEEN_MS,
            apply,
            coalesce: true,
        }, batch);
    }

    /** Stops measuring and gives every actor its own style back. */
    clear() {
        this.stop();
        this._paused = false;
        for (const [actor, entry] of this._styled) {
            adaptiveColorTweener.cancel(actor);
            actor.disconnect(entry.destroyId);
            actor.remove_style_class_name('liquid-glass-text-dark');
            actor.remove_style_class_name('liquid-glass-text-light');
            actor.set_style(entry.style || null);
        }
        this._styled.clear();
    }
}

function collectText(actor, out) {
    if (!actor || !actor.visible)
        return;
    // Include common panel text/icon actors (clock label, app menu label, status icons/buttons).
    if (actor instanceof St.Label || actor instanceof St.Icon || actor instanceof St.Button) {
        out.push(actor);
    }
    // Also catch Clutter.Text / other icon-like actors that may not be St.Label/St.Icon subclasses.
    const ctor = actor?.constructor?.name ?? '';
    if (ctor === 'Text' || ctor === 'ClutterText')
        out.push(actor);
    try {
        for (const child of actor.get_children?.() ?? [])
            collectText(child, out);
    }
    catch (_e) { }
}
