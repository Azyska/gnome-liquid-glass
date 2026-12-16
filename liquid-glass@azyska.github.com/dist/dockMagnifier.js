import Clutter from 'gi://Clutter';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { startStageLoop, stopStageLoop } from './animation/frameLoops.js';
import { isFrameSyncFrozen } from './animation/frameSync.js';
import { runtimeGate } from './runtimeGate.js';
import { isActorValid } from './actors/lifecycle.js';
const ICON_SELECTOR_HINTS = ['dash-item-container', 'app-well-app', 'show-apps'];
const EPSILON = 0.01;
const RETURN_EPSILON = 0.005;
const SMOOTHING = 0.28;

export class DockMagnifier {
    _settings;
    _container;
    _items = [];
    _signals = [];
    _stageSignal = 0;
    _frameId = 0;
    _pointerInside = false;
    _settling = false;
    _enabled = false;
    _maxScale = 1.45;
    _radius = 120;
    _hoverX = 0;
    _hoverY = 0;
    _vertical = false;
    _destroyed = false;

    constructor(container, settings) {
        this._container = container;
        this._settings = settings;
    }

    setup() {
        if (!this._container || !this._settings)
            return;
        this._enabled = this._settings.get_boolean('dock-magnify-enabled');
        this._maxScale = this._settings.get_double('dock-magnify-scale');
        this._radius = this._settings.get_int('dock-magnify-radius');
        this._signals.push(this._settings.connect('changed::dock-magnify-enabled', () => {
            this._enabled = this._settings.get_boolean('dock-magnify-enabled');
            if (!this._enabled)
                this._releaseToNormal();
            else
                this._refreshItems();
        }));
        this._signals.push(this._settings.connect('changed::dock-magnify-scale', () => {
            this._maxScale = this._settings.get_double('dock-magnify-scale');
            if (this._pointerInside)
                this._updateTargets();
        }));
        this._signals.push(this._settings.connect('changed::dock-magnify-radius', () => {
            this._radius = this._settings.get_int('dock-magnify-radius');
            if (this._pointerInside)
                this._updateTargets();
        }));
        // Pointer tracking on the container. Reactive containers (Dash to Dock) emit these.
        this._container.reactive = true;
        this._container.track_hover = true;
        this._signals.push(this._container.connect('notify::hover', () => {
            if (this._container.hover)
                this._onEnter();
            else
                this._onLeave();
        }));
        this._signals.push(this._container.connect('motion-event', (_a, event) => {
            this._onMotion(event);
            return Clutter.EVENT_PROPAGATE;
        }));
        this._signals.push(this._container.connect('leave-event', () => {
            this._onLeave();
            return Clutter.EVENT_PROPAGATE;
        }));
        // Also track child changes so icon list stays current.
        this._signals.push(this._container.connect('child-added', () => this._refreshItems()));
        this._signals.push(this._container.connect('child-removed', () => this._refreshItems()));
        // A stage capture can miss leave in some cases; poll pointer only while active/settling via stage loop.
        this._refreshItems();
    }

    cleanup() {
        this._destroyed = true;
        this._stopLoop();
        this._restoreItems();
        // We recorded in order: 3 settings signals, then container signals.
        const settingsCount = 3;
        for (let i = 0; i < this._signals.length; i++) {
            const id = this._signals[i];
            if (!id)
                continue;
            try {
                if (i < settingsCount) {
                    this._settings.disconnect(id);
                }
                else if (isActorValid(this._container)) {
                    this._container.disconnect(id);
                }
            }
            catch (_e) {
                // already disconnected/destroyed
            }
        }
        this._signals = [];
        this._items = [];
    }

    get _frameSlot() { return { get: () => this._frameId, set: (id) => { this._frameId = id; } }; }

    get _stageSlot() { return { get: () => this._stageSignal, set: (id) => { this._stageSignal = id; } }; }

    _startLoop() {
        if (this._stageSignal !== 0 || this._frameId !== 0)
            return;
        startStageLoop(this._stageSlot, this._frameSlot, () => this._tick());
    }

    _stopLoop() {
        stopStageLoop(this._stageSlot, this._frameSlot);
    }

    _onEnter() {
        if (!this._enabled || this._destroyed)
            return;
        this._pointerInside = true;
        this._refreshItems();
        const [px, py] = global.get_pointer();
        this._hoverX = px;
        this._hoverY = py;
        this._updateTargets();
        this._startLoop();
    }

    _onLeave() {
        this._pointerInside = false;
        this._releaseToNormal();
    }

    _onMotion(event) {
        if (!this._enabled || this._destroyed)
            return;
        const [sx, sy] = event.get_coords();
        this._hoverX = sx;
        this._hoverY = sy;
        if (!this._pointerInside)
            this._pointerInside = true;
        this._updateTargets();
        this._startLoop();
    }

    _isPointerOverDock(stageX, stageY) {
        if (!isActorValid(this._container) || !this._container.mapped)
            return false;
        const [ax, ay] = this._container.get_transformed_position();
        const [aw, ah] = this._container.get_transformed_size();
        const margin = 8;
        return stageX >= ax - margin && stageX <= ax + aw + margin &&
            stageY >= ay - margin && stageY <= ay + ah + margin;
    }

    _refreshItems() {
        if (!isActorValid(this._container))
            return;
        const next = [];
        const seen = new Set();
        const collect = (actor) => {
            if (!(actor instanceof St.Widget))
                return;
            for (const child of actor.get_children()) {
                if (!(child instanceof St.Widget))
                    continue;
                if (this._isDockItem(child)) {
                    seen.add(child);
                    const existing = this._items.find(i => i.actor === child);
                    if (existing) {
                        next.push(existing);
                    }
                    else {
                        const icon = this._findIconWidget(child);
                        const [bw, bh] = child.get_size();
                        const item = {
                            actor: child,
                            icon,
                            baseW: bw > 0 ? bw : child.width,
                            baseH: bh > 0 ? bh : child.height,
                            baseIconSize: icon && typeof icon.icon_size === 'number' ? icon.icon_size : null,
                            scale: 1,
                            target: 1,
                            destroyId: child.connect('destroy', () => this._removeItem(child)),
                            iconDestroyId: icon ? icon.connect('destroy', () => { const it = this._items.find(x => x.icon === icon); if (it)
                                it.icon = null; }) : 0,
                        };
                        next.push(item);
                    }
                }
                else {
                    // Dash to Dock nests items (dash -> box -> dashItemContainer)
                    collect(child);
                }
            }
        };
        collect(this._container);
        // keep items not seen? drop them
        for (const old of this._items) {
            if (seen.has(old.actor))
                continue;
            this._restoreItem(old);
            this._disconnectItem(old);
        }
        this._items = next;
        this._vertical = this._detectVertical();
    }

    _isDockItem(actor) {
        const name = (actor.get_name?.() || '').toLowerCase();
        const style = (actor.get_style_class_name?.() || '').toLowerCase();
        const text = `${name} ${style}`;
        if (text.includes('dash-separator'))
            return false;
        if (ICON_SELECTOR_HINTS.some(h => text.includes(h)))
            return true;
        // Common Dash to Dock structure: child has an icon child and is a direct clickable item.
        const hasIcon = actor.get_children().some(c => c instanceof St.Icon || c.icon_name !== undefined);
        return hasIcon && actor.reactive;
    }

    _findIconWidget(actor) {
        const stack = [...actor.get_children()];
        while (stack.length) {
            const c = stack.shift();
            if (c instanceof St.Icon)
                return c;
            if (c.icon_size !== undefined && c instanceof St.Widget)
                return c;
            stack.push(...c.get_children());
        }
        return null;
    }

    _detectVertical() {
        if (!isActorValid(this._container))
            return false;
        const [w, h] = this._container.get_transformed_size();
        if (w > 0 && h > 0)
            return h > w * 1.2;
        const monitor = Main.layoutManager.findMonitorForActor(this._container);
        if (!monitor)
            return false;
        const [x, y] = this._container.get_transformed_position();
        const centerX = x + w / 2;
        const centerY = y + h / 2;
        const distLeft = Math.abs(centerX - monitor.x);
        const distRight = Math.abs(monitor.x + monitor.width - centerX);
        const distTop = Math.abs(centerY - monitor.y);
        const distBottom = Math.abs(monitor.y + monitor.height - centerY);
        return Math.min(distLeft, distRight) < Math.min(distTop, distBottom);
    }

    _updateTargets() {
        if (!this._enabled || !this._pointerInside || !isActorValid(this._container))
            return;
        this._refreshItemsIfNeeded();
        const maxScale = Math.max(1, this._maxScale);
        const radius = Math.max(40, this._radius);
        for (const item of this._items) {
            if (!isActorValid(item.actor) || !item.actor.mapped) {
                item.target = 1;
                continue;
            }
            const [ax, ay] = item.actor.get_transformed_position();
            const [aw, ah] = item.actor.get_transformed_size();
            const center = this._vertical ? (ay + ah / 2) : (ax + aw / 2);
            const pointer = this._vertical ? this._hoverY : this._hoverX;
            const dist = Math.abs(pointer - center);
            const t = Math.min(1, dist / radius);
            const falloff = 1 - t * t; // parabolic
            item.target = 1 + (maxScale - 1) * falloff;
        }
        this._settling = true;
    }

    _refreshItemsIfNeeded() {
        // If items were destroyed/recreated, keep list healthy.
        if (this._items.some(i => !isActorValid(i.actor)))
            this._refreshItems();
    }

    _releaseToNormal() {
        for (const item of this._items)
            item.target = 1;
        this._settling = true;
        // If nothing is active, no need to run.
        if (this._items.length === 0)
            this._stopLoop();
        else
            this._startLoop();
    }

    _tick() {
        if (this._destroyed || !isActorValid(this._container)) {
            this._stopLoop();
            return;
        }
        if (isFrameSyncFrozen() || runtimeGate.isLocked)
            return;
        if (!this._container.mapped) {
            this._pointerInside = false;
            this._releaseToNormal();
        }
        // Stop when pointer is not inside and animation has settled.
        if (!this._pointerInside && !this._settling) {
            this._stopLoop();
            return;
        }
        // Safety: if pointer left but hover state got stuck.
        if (this._pointerInside) {
            const [px, py] = global.get_pointer();
            if (!this._isPointerOverDock(px, py)) {
                this._pointerInside = false;
                this._releaseToNormal();
            }
        }
        let moving = false;
        for (const item of this._items) {
            if (!isActorValid(item.actor))
                continue;
            const target = this._pointerInside ? item.target : 1;
            const diff = target - item.scale;
            if (Math.abs(diff) < (this._pointerInside ? EPSILON : RETURN_EPSILON)) {
                if (Math.abs(item.scale - target) > 0.0001) {
                    item.scale = target;
                    this._applyScale(item, item.scale);
                }
                continue;
            }
            moving = true;
            item.scale += diff * SMOOTHING;
            this._applyScale(item, item.scale);
        }
        this._settling = moving;
        if (!this._pointerInside && !moving) {
            // fully settled back to normal
            for (const item of this._items)
                this._applyScale(item, 1);
            this._stopLoop();
        }
    }

    _applyScale(item, scale) {
        if (!isActorValid(item.actor))
            return;
        const icon = item.icon && isActorValid(item.icon) ? item.icon : this._findIconWidget(item.actor);
        if (icon && icon !== item.icon) {
            if (item.iconDestroyId && item.icon && isActorValid(item.icon)) {
                try {
                    item.icon.disconnect(item.iconDestroyId);
                }
                catch (_e) { }
            }
            item.icon = icon;
            item.baseIconSize = typeof icon.icon_size === 'number' ? icon.icon_size : item.baseIconSize;
            item.iconDestroyId = icon.connect('destroy', () => { if (item.icon === icon)
                item.icon = null; });
        }
        if (icon && item.baseIconSize && typeof icon.set_icon_size === 'function') {
            const newSize = Math.max(16, Math.round(item.baseIconSize * scale));
            if (icon.icon_size !== newSize) {
                try {
                    icon.set_icon_size(newSize);
                }
                catch (_e) { }
            }
            // Reset visual scale in case it was used before.
            if (icon.scale_x !== 1 || icon.scale_y !== 1) {
                icon.set_scale(1, 1);
            }
            return;
        }
        // Fallback: visual scale (may not affect dock glass bounds, but safe no-op fallback).
        icon?.set_scale(scale, scale);
    }

    _restoreItem(item) {
        if (item.icon && isActorValid(item.icon)) {
            if (item.baseIconSize && typeof item.icon.set_icon_size === 'function') {
                try {
                    item.icon.set_icon_size(item.baseIconSize);
                }
                catch (_e) { }
            }
            try {
                item.icon.set_scale(1, 1);
            }
            catch (_e) { }
        }
        item.scale = 1;
        item.target = 1;
    }

    _disconnectItem(item) {
        if (item.destroyId && isActorValid(item.actor)) {
            try {
                item.actor.disconnect(item.destroyId);
            }
            catch (_e) { }
        }
        item.destroyId = 0;
        if (item.iconDestroyId && item.icon && isActorValid(item.icon)) {
            try {
                item.icon.disconnect(item.iconDestroyId);
            }
            catch (_e) { }
        }
        item.iconDestroyId = 0;
    }

    _restoreItems() {
        for (const item of this._items) {
            this._restoreItem(item);
            this._disconnectItem(item);
        }
    }

    _removeItem(actor) {
        const idx = this._items.findIndex(i => i.actor === actor);
        if (idx < 0)
            return;
        const [item] = this._items.splice(idx, 1);
        this._disconnectItem(item);
    }
}
