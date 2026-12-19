import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import St from 'gi://St';
import GLib from 'gi://GLib';

import { BackdropGlass } from './rendering/backdropGlass.js';
import type { GlassRegion } from './rendering/glassRenderer.js';
import { ensureGlassAllocated } from './actors/allocation.js';
import { isActorValid } from './actors/lifecycle.js';
import { startSyncLoop, stopStageLoop } from './animation/frameLoops.js';
import { hexToColorArray } from './animation/colors.js';
import { sanitizeColorPreference } from './contrastSampler.js';
import { AdaptiveTextColor } from './adaptiveText.js';
import type { Logger } from './logger.js';

export type TopBarStyle = 'off' | 'pill' | 'islands';

// Extra space for shader edge effects.
const SHADER_PADDING = 20;
// Space for the pill shadow.
const SHADOW_ROOM = 48;
const SIDES = ['top', 'bottom', 'left', 'right'] as const;
type Insets = Record<typeof SIDES[number], number>;

function sanitizeStyle(value: string): TopBarStyle {
  return value === 'pill' || value === 'islands' ? value : 'off';
}

/** Glass behind the top bar: one pill or separate islands for its three button groups. */
export class TopBarManager {
  private _style: TopBarStyle = 'off';
  private _glass: BackdropGlass | null = null;
  private _settingsIds: number[] = [];
  private _frameSyncId = 0;
  private _frameSignalId = 0;
  private _lastKey = '';
  private _lastIslandRects: number[][] = [];
  private _islandGeometryHoldFrames = 0;
  private _text: AdaptiveTextColor;
  // Original styles for the panel and its boxes.
  private _savedStyles: [St.Widget, string | null][] = [];
  private _childrenStyles: [St.Widget, string | null][] = [];
  private _panelStyleId = 0;
  private _margin: Insets = { top: 0, bottom: 0, left: 0, right: 0 };
  private _padding: Insets = { top: 0, bottom: 0, left: 0, right: 0 };
  private _boxSignalIds: [St.Widget, number][] = [];
  private _containerSignalIds: [St.Widget, number][] = [];
  private _containerTargets: [St.Widget, St.Widget][] = [];
  private _forwardedPresses = new Map<St.Widget, { touch: boolean, native: boolean }>();
  private _stagePointerSignalId = 0;
  private _applyingLayout = false;
  private _menuSignalIds: { obj: any, id: number, destroyId?: number }[] = [];
  private _destroyedObjects = new WeakSet<object>();
  private _destroyWatchIds = new Map<object, number>();
  private _menuPressActive = false;
  private _menuResumeId = 0;
  private _layoutDeferred = false;
  // Menus are scanned periodically instead of walked on every frame.
  private _menus = new Set<any>();
  private _menuScanFrames = 0;
  // Locked Light Glass mode: fixed panel material + fixed dark text.
  private _fixedLightGlass = true;

  constructor(private _path: string, private _settings: Gio.Settings, private _logger: Logger) {
    this._text = new AdaptiveTextColor(() => this._textRoots(), () => (this._glass ? [this._glass] : []),
      _logger, 'top bar', {
        // Freeze adaptive restyling while a top bar menu is being clicked/open
        // (button state repaint/flicker). The press guard covers the gap before
        // GNOME reports open-state-changed.
        paused: () => this._menuActive(),
      });
  }

  private _startupSignalId = 0;
  private _startupTimeoutId = 0;
  private _startupIdleId = 0;
  private _startupReady = false;
  private _panelClassesApplied = false;

  setup(): void {
    const watch = (key: string, fn: () => void) =>
      this._settingsIds.push(this._settings.connect(`changed::${key}`, fn));
    watch('top-bar-style', () => this._apply());
    // Keep only layout/shape-relevant updates; material is locked to Light Glass for consistency.
    for (const key of ['blur-radius', 'corner-radius'])
      watch(`top-bar-${key}`, () => this._applyMaterial());
    for (const key of ['enable-adaptive-text-color', 'sample-interval-ms', 'adaptive-text-preference', 'tint-color', 'tint-strength', 'brightness', 'contrast', 'saturation'])
      watch(`top-bar-${key}`, () => { this._applyMaterial(); this._syncText(); });
    for (const side of SIDES) {
      watch(`top-bar-margin-${side}`, () => this._applyLayout());
      watch(`top-bar-padding-${side}`, () => this._applyLayout());
    }
    this._apply();
    // Keep watching panel children even with top-bar-style=off: adaptive text
    // still runs, and new menus must be discovered for the click freeze.
    this._ensureBoxSignals();
    this._connectMenuSignals();
  }

  private _key(suffix: string): string {
    return `top-bar-${suffix}`;
  }

  private _cancelStartupSync(): void {
    if (this._startupSignalId) {
      try { (Main.layoutManager as any).disconnect(this._startupSignalId); } catch (_e) {}
      this._startupSignalId = 0;
    }
    if (this._startupTimeoutId) {
      GLib.Source.remove(this._startupTimeoutId);
      this._startupTimeoutId = 0;
    }
    if (this._startupIdleId) {
      GLib.Source.remove(this._startupIdleId);
      this._startupIdleId = 0;
    }
  }

  private _applyPanelClasses(): void {
    // Only apply both classes together when glass is actually active. With top-bar-style=off
    // no glass exists, so applying half of the pair causes opacity/background blink on menu clicks.
    if (this._panelClassesApplied || this._style === 'off' || !this._glass) return;
    const panel = Main.panel as any;
    if (!isActorValid(panel)) return;
    panel.add_style_class_name('liquid-glass-transparent');
    panel.add_style_class_name('liquid-glass-topbar');
    this._panelClassesApplied = true;
  }

  private _scheduleInitialSync(): void {
    this._cancelStartupSync();
    // Sync immediately (no startup-complete delay) to avoid full top-bar blink.
    this._startupIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
      this._startupIdleId = 0;
      if (!this._glass) return GLib.SOURCE_REMOVE;
      this._startupReady = true;
      ensureGlassAllocated(this._glass);
      this._sync(); // shows glass first
      this._applyPanelClasses(); // then make panel transparent once
      this._applyMaterial(); // lock light glass material before first visible frame settles
      this._syncText();
      return GLib.SOURCE_REMOVE;
    });
  }

  private _apply(): void {
    let style = sanitizeStyle(this._settings.get_string('top-bar-style'));
    // Keep the top bar glass active by default. "off" would leave #panel opaque/black
    // after blur-my-shell is disabled, so treat it as the safe default pill.
    if ((style as string) === 'off') style = 'pill';
    if (style === this._style) {
      // Style unchanged, but adaptive-text settings may have changed (or first apply in same style).
      this._syncText();
      return;
    }
    this._remove();
    this._style = style;
    if (style !== 'off') this._create();
    this._syncText();
    // Menu state must be watched even when glass is off: adaptive text still runs.
    this._ensureBoxSignals();
    this._connectMenuSignals();
  }

  private _create(): void {
    const panel = Main.panel as any;
    const panelBox = Main.layoutManager.panelBox;

    const glass = new BackdropGlass({
      extensionPath: this._path, settings: this._settings, logger: this._logger, owner: 'top-bar', outline: 'top-bar',
    } as any);
    this._glass = glass;
    glass.reactive = false;
    glass.hide();
    this._startupReady = false;
    this._panelClassesApplied = false;
    glass.setPadding(SHADER_PADDING);
    glass.setIsDock(false);
    glass.setMultiRegionMode(this._style === 'islands');
    glass.setShadowMaxRadius(SHADOW_ROOM - 8);
    // Draw the glass below the panel.
    Main.layoutManager.uiGroup.insert_child_below(glass, panelBox);
    this._applyMaterial();
    this._lastKey = '';
    this._lastIslandRects = [];
    this._islandGeometryHoldFrames = 0;
    this._savedStyles = [panel, panel._leftBox, panel._centerBox, panel._rightBox].map(actor => [actor, actor.get_style()]);
    this._childrenStyles = [];
    // Reapply layout when the theme changes the bar height.
    this._panelStyleId = panel.connect('style-changed', () => this._applyLayout());
    this._applyLayout();
    this._ensureBoxSignals();
    this._stagePointerSignalId = global.stage.connect('captured-event', (_actor, event: Clutter.Event) => this._onStageEvent(event));

    startSyncLoop(this._frameSignalSlot, this._frameSlot, {
      // The glass may be destroyed before shutdown cleanup runs.
      alive: () => !!this._glass && isActorValid(this._glass),
      honourFreeze: true,
      errorTag: 'TopBarManager',
      step: () => {
        if (!this._startupReady) return;
        ensureGlassAllocated(this._glass);
        this._sync();
      },
    });
    // Delay initial sync during login/startup to avoid competing with shell startup animation frames.
    this._scheduleInitialSync();
  }

  private _menuActive(): boolean {
    return this._menuPressActive || this._hasOpenMenu();
  }

  // ArcMenu replaces the button's own menu with arcMenu/arcMenuContextMenu.
  private _menusOf(item: any): any[] {
    return [item?.menu, item?._delegate?.menu, item?.arcMenu, item?.arcMenuContextMenu].filter(Boolean);
  }

  private _refreshMenuSet(): void {
    this._menus.clear();
    const panel = Main.panel as any;
    const add = (item: any) => { for (const menu of this._menusOf(item)) this._menus.add(menu); };
    for (const item of Object.values(panel?.statusArea ?? {})) add(item);
    for (const box of [panel?._leftBox, panel?._centerBox, panel?._rightBox]) {
      for (const child of (box as any)?.get_children?.() ?? []) {
        if (!(child instanceof St.Widget)) continue;
        add(this._findPanelButton(child) ?? child);
      }
    }
  }

  private _clearMenuResume(): void {
    if (!this._menuResumeId) return;
    GLib.Source.remove(this._menuResumeId);
    this._menuResumeId = 0;
  }

  private _scheduleMenuResume(delayMs: number): void {
    this._clearMenuResume();
    this._menuResumeId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
      this._menuResumeId = 0;
      this._menuPressActive = false;
      if (this._layoutDeferred) {
        this._layoutDeferred = false;
        this._applyLayout();
      }
      this._syncText();
      return GLib.SOURCE_REMOVE;
    });
  }

  private _isLiveObj(obj: any): boolean {
    if (!obj) return false;
    if (typeof obj === 'object' && this._destroyedObjects.has(obj)) return false;
    try {
      // Disposed GObjects throw on property access in GJS.
      const desc = (globalThis as any).imports?.gi?.GObject?.Object?.prototype?.toString?.call?.(obj);
      if (typeof desc === 'string' && (desc.includes('(DISPOSED)') || desc.includes('(FINALIZED)'))) return false;
    } catch (_e) {}
    try {
      void (obj as any).isOpen;
      return true;
    } catch (_e) {
      return false;
    }
  }

  private _markDestroyed(obj: any): void {
    if (obj && typeof obj === 'object') this._destroyedObjects.add(obj);
  }

  private _watchDestroy(obj: any, onDestroy?: () => void): void {
    if (!obj || typeof obj !== 'object' || typeof obj.connect !== 'function') return;
    if (this._destroyWatchIds.has(obj)) return;
    try {
      const id = obj.connect('destroy', () => {
        this._destroyWatchIds.delete(obj);
        this._markDestroyed(obj);
        try { onDestroy?.(); } catch (_e) {}
      });
      this._destroyWatchIds.set(obj, id);
    } catch (_e) {
      this._markDestroyed(obj);
    }
  }

  private _safeDisconnect(obj: any, id: number | undefined): void {
    if (!obj || !id) return;
    if (typeof obj !== 'object') return;
    if (this._destroyedObjects.has(obj)) return;
    try {
      if (!this._isLiveObj(obj) && typeof (obj as any).signalHandlerIsConnected !== 'function') return;
      if (typeof (obj as any).signalHandlerIsConnected === 'function') {
        if (!(obj as any).signalHandlerIsConnected(id)) return;
      }
      obj.disconnect(id);
    } catch (_e) {
      // Object may already be disposed or handler already removed.
    }
  }

  private _disconnectMenuSignals(): void {
    for (const entry of this._menuSignalIds) {
      const { obj, id, destroyId } = entry;
      this._safeDisconnect(obj, id);
      // destroy watch may be shared in _destroyWatchIds; disconnect it only if tracked there.
      if (destroyId && obj && this._destroyWatchIds.get(obj) === destroyId) {
        this._safeDisconnect(obj, destroyId);
        this._destroyWatchIds.delete(obj);
      } else if (destroyId) {
        this._safeDisconnect(obj, destroyId);
      }
    }
    this._menuSignalIds = [];
  }

  private _connectMenuSignals(): void {
    this._disconnectMenuSignals();
    this._refreshMenuSet();
    for (const menu of [...this._menus]) {
      let id = 0;
      try {
        if (!menu || typeof menu.connect !== 'function' || this._destroyedObjects.has(menu) || !this._isLiveObj(menu)) {
          this._menus.delete(menu);
          continue;
        }
        this._watchDestroy(menu, () => {
          this._menus.delete(menu);
          this._menuSignalIds = this._menuSignalIds.filter(e => e.obj !== menu);
        });
        id = menu.connect('open-state-changed', (_menu: any, isOpen: boolean) => {
          if (this._destroyedObjects.has(menu)) return;
          if (isOpen) {
            this._clearMenuResume();
            this._menuPressActive = true;
          } else {
            this._layoutDeferred = true;
            this._scheduleMenuResume(250);
          }
          this._syncText();
        });
        this._menuSignalIds.push({ obj: menu, id, destroyId: this._destroyWatchIds.get(menu) });
      } catch (_e) {
        // Dead/disposed object; drop it from cache.
        this._menus.delete(menu);
        this._safeDisconnect(menu, id);
      }
    }
  }

  private _ensureBoxSignals(): void {
    if (this._boxSignalIds.length === 0) this._connectBoxSignals();
  }

  private _connectBoxSignals(): void {
    const panel = Main.panel as any;
    for (const box of [panel._leftBox, panel._centerBox, panel._rightBox]) {
      if (!box || typeof box.connect !== 'function') continue;
      this._watchDestroy(box, () => {
        this._boxSignalIds = this._boxSignalIds.filter(([actor]) => actor !== box);
      });
      try {
        const addedId = box.connect('child-added', () => {
          this._connectMenuSignals();
          this._applyLayout();
          this._syncText();
        });
        // A removed button may be re-added elsewhere, so it gets its own styles back.
        const removedId = box.connect('child-removed', (_box: St.Widget, child: Clutter.Actor) => this._releaseChild(child));
        this._boxSignalIds.push([box, addedId], [box, removedId]);
      } catch (_e) {
        // Box may be disposed during shell startup/restart.
      }
    }
  }

  private _releaseChild(child: Clutter.Actor): void {
    const target = this._containerTargets.find(([container]) => container === child)?.[1];
    for (const [actor, style] of this._childrenStyles) {
      if (actor === child || actor === target) {
        try { if (isActorValid(actor)) this._setStyleIfChanged(actor, style); } catch (_e) {}
      }
    }
    this._childrenStyles = this._childrenStyles.filter(([actor]) => actor !== child && actor !== target);
    if (!target) return;
    for (const [actor, id] of this._containerSignalIds) {
      if (actor === child || actor === target) {
        this._safeDisconnect(actor, id);
      }
    }
    this._containerSignalIds = this._containerSignalIds.filter(([actor]) => actor !== child && actor !== target);
    this._containerTargets = this._containerTargets.filter(([container]) => container !== child);
    this._forwardedPresses.delete(child as St.Widget);
    try { (child as St.Widget).reactive = false; } catch (_e) {}
    try {
      if (isActorValid(target)) {
        this._setPseudoClass(target, 'hover', false);
        this._setPseudoClass(target, 'active', false);
      }
    } catch (_e) {}
  }

  private _disconnectBoxSignals(): void {
    for (const [box, id] of this._boxSignalIds) {
      this._safeDisconnect(box, id);
    }
    this._boxSignalIds = [];
  }

  private _applyMaterial(): void {
    const glass = this._glass;
    if (!glass) return;
    // Locked Light Glass: keep top bar appearance consistent in all states (desktop/widgets/overview).
    glass.setTintColor(1, 1, 1);
    glass.setTintStrength(0.35);
    glass.setBlurRadius(this._settings.get_int(this._key('blur-radius')));
    glass.setCornerRadius(this._settings.get_double(this._key('corner-radius')));
    glass.setBrightness(1.0);
    glass.setContrast(1.0);
    glass.setSaturation(1.0);
    // Fixed look: no dynamic adaptive recolor based on backdrop.
    this._text.invalidate();
  }

  private _insets(kind: 'margin' | 'padding'): Insets {
    return Object.fromEntries(SIDES.map(side => [side, this._settings.get_int(this._key(`${kind}-${side}`))])) as Insets;
  }

  // Buttons made without a menu carry a dummy one and act on their own handlers.
  private _targetMenu(target: St.Widget): PopupMenu.PopupMenuBase | null {
    const anyTarget = target as any;
    const menu = anyTarget.menu ?? anyTarget._delegate?.menu;
    return menu instanceof PopupMenu.PopupMenuBase ? menu : null;
  }

  private _eventComesFromTarget(target: St.Widget, event: Clutter.Event): boolean {
    let source: Clutter.Actor | null = event.get_source();
    while (source) {
      if (source === target) return true;
      source = source.get_parent();
    }
    return false;
  }

  // A bounds test rather than a pick: this runs every frame and a pick walks the whole stage.
  private _pointerIsOverContainer(container: St.Widget): boolean {
    if (!container.mapped) return false;
    const [px, py] = global.get_pointer();
    const [x, y] = container.get_transformed_position();
    const [w, h] = container.get_transformed_size();
    return px >= x && px < x + w && py >= y && py < y + h;
  }

  private _setPseudoClass(target: St.Widget, name: 'hover' | 'active', active: boolean): void {
    const has = target.has_style_pseudo_class?.(name) ?? false;
    if (active && !has) target.add_style_pseudo_class(name);
    else if (!active && has) target.remove_style_pseudo_class(name);
  }

  private _syncForwardedHover(): void {
    for (const [container, target] of this._containerTargets) {
      if (!isActorValid(container) || !isActorValid(target)) continue;
      if (this._pointerIsOverContainer(container)) {
        this._setPseudoClass(target, 'hover', true);
      } else {
        // Overlays can suppress leave-event, so the state is also cleared here.
        this._setPseudoClass(target, 'hover', false);
        this._setPseudoClass(target, 'active', false);
        this._forwardedPresses.delete(container);
      }
    }
  }

  private _isPress(event: Clutter.Event): boolean {
    const type = event.type();
    if (type === Clutter.EventType.TOUCH_BEGIN) return true;
    return type === Clutter.EventType.BUTTON_PRESS && event.get_button() === Clutter.BUTTON_PRIMARY;
  }

  private _toggleOverview(): void {
    if (Main.overview.shouldToggleByCornerOrButton()) Main.overview.toggle();
  }

  // A press on the wrapper above or below the button. Menus open on press, as the panel's own
  // buttons do, so their release needs no handling; Activities and plain buttons act on release.
  private _onWrapperPress(container: St.Widget, target: St.Widget, event: Clutter.Event): boolean {
    const touch = event.type() === Clutter.EventType.TOUCH_BEGIN;
    if (target.get_name() !== 'panelActivities') {
      let menu: PopupMenu.PopupMenuBase | null = null;
      let wasOpen = false;
      try {
        menu = this._targetMenu(target);
        wasOpen = !!(menu as any)?.isOpen;
      } catch (_e) {
        menu = null;
      }
      if (menu) {
        // Freeze before GNOME flips menu.isOpen; avoid theme/style races on click.
        this._menuPressActive = true;
        this._layoutDeferred = true;
        this._scheduleMenuResume(1500);
        this._syncText();
      }
      let handled: boolean = Clutter.EVENT_PROPAGATE as unknown as boolean;
      try {
        handled = target.emit(touch ? 'touch-event' : 'button-press-event', event.copy()) as unknown as boolean;
      } catch (_e) {
        return Clutter.EVENT_STOP;
      }
      if (menu) {
        try {
          // AppIndicator buttons toggle their menu in the press handler, at once or after the
          // double-click wait, and still propagate; a second toggle here closes it mid-animation.
          const selfToggled = (menu as any).isOpen !== wasOpen
            || Boolean((target as St.Widget & { _waitDoubleClickPromise?: unknown })._waitDoubleClickPromise);
          if (handled !== Clutter.EVENT_STOP && !selfToggled) (menu as any).toggle?.();
        } catch (_e) {
          // Menu may be disposed while clicked.
        }
        return Clutter.EVENT_STOP;
      }
    }
    this._setPseudoClass(target, 'active', true);
    this._forwardedPresses.set(container, { touch, native: false });
    return Clutter.EVENT_STOP;
  }

  // The stage sees every release first, also one that ends outside the wrapper.
  private _onStageEvent(event: Clutter.Event): boolean {
    const type = event.type();
    if (this._isPress(event)) {
      // Layout changes can move the picked actor between press and release.
      for (const [container, target] of this._containerTargets) {
        if (!this._eventComesFromTarget(target, event)) continue;
        if (!this._targetMenu(target))
          this._forwardedPresses.set(container, { touch: type === Clutter.EventType.TOUCH_BEGIN, native: true });
        break;
      }
      return Clutter.EVENT_PROPAGATE;
    }

    const touchEnd = type === Clutter.EventType.TOUCH_END;
    if (!touchEnd && (type !== Clutter.EventType.BUTTON_RELEASE || event.get_button() !== Clutter.BUTTON_PRIMARY))
      return Clutter.EVENT_PROPAGATE;

    for (const [container, press] of this._forwardedPresses) {
      if (press.touch !== touchEnd) continue;
      this._forwardedPresses.delete(container);
      const target = this._containerTargets.find(([candidate]) => candidate === container)?.[1];
      if (!target || !isActorValid(target)) return Clutter.EVENT_STOP;
      this._setPseudoClass(target, 'active', false);

      if (press.native && this._eventComesFromTarget(target, event)) return Clutter.EVENT_PROPAGATE;
      if (!this._pointerIsOverContainer(container)) return Clutter.EVENT_PROPAGATE;

      if (target.get_name() === 'panelActivities')
        this._toggleOverview();
      else if (target instanceof St.Button)
        target.emit('clicked', Clutter.BUTTON_PRIMARY);
      else
        target.emit(touchEnd ? 'touch-event' : 'button-release-event', event.copy());
      return Clutter.EVENT_STOP;
    }
    return Clutter.EVENT_PROPAGATE;
  }

  private _setupContainerForwarding(container: St.Widget, target: St.Widget): void {
    if (this._containerTargets.some(([actor]) => actor === container)) return;

    // If the shell disposes/recreates panel buttons (QuickSettings/indicators), drop cache immediately.
    this._watchDestroy(container, () => this._releaseChild(container));
    this._watchDestroy(target, () => this._releaseChild(container));

    const clearHover = () => {
      // Menu clicks flip theme pseudo-classes; never fight them mid-click.
      if (this._menuActive()) return Clutter.EVENT_PROPAGATE;
      if (!this._pointerIsOverContainer(container)) {
        this._setPseudoClass(target, 'hover', false);
        this._setPseudoClass(target, 'active', false);
      }
      return Clutter.EVENT_PROPAGATE;
    };
    let enterId = 0;
    let leaveId = 0;
    let targetLeaveId = 0;
    let pressId = 0;
    try {
      enterId = container.connect('enter-event', () => {
        if (this._menuActive()) return Clutter.EVENT_PROPAGATE;
        this._setPseudoClass(target, 'hover', true);
        return Clutter.EVENT_PROPAGATE;
      });
      leaveId = container.connect('leave-event', clearHover);
      targetLeaveId = target.connect('leave-event', clearHover);
      // Presses that reach the button itself keep their normal path.
      pressId = container.connect('captured-event', (_actor, event: Clutter.Event) => {
        if (!this._isPress(event) || this._eventComesFromTarget(target, event)) return Clutter.EVENT_PROPAGATE;
        return this._onWrapperPress(container, target, event);
      });
    } catch (_e) {
      this._safeDisconnect(container, enterId);
      this._safeDisconnect(container, leaveId);
      this._safeDisconnect(target, targetLeaveId);
      this._safeDisconnect(container, pressId);
      return;
    }

    this._containerTargets.push([container, target]);
    this._containerSignalIds.push([container, enterId], [container, leaveId], [target, targetLeaveId], [container, pressId]);
  }

  private _disconnectContainerSignals(): void {
    // The panel's wrappers are not reactive on their own.
    for (const [container] of this._containerTargets) {
      try { if (isActorValid(container)) container.reactive = false; } catch (_e) {}
    }
    for (const [actor, id] of this._containerSignalIds) {
      this._safeDisconnect(actor, id);
    }
    this._containerSignalIds = [];
    this._containerTargets = [];
    this._forwardedPresses.clear();
    if (this._stagePointerSignalId) {
      try { global.stage.disconnect(this._stagePointerSignalId); } catch (_e) {}
      this._stagePointerSignalId = 0;
    }
  }

  private _setStyleIfChanged(actor: St.Widget, style: string | null): void {
    const next = style ?? '';
    if ((actor.get_style() ?? '') === next) return;
    actor.set_style(next || null);
  }

  // The bar grows by the margin and padding while each button keeps the theme's height. The
  // wrappers around the buttons fill the whole bar, so a press at the screen edge still lands.
  private _applyLayout(): void {
    // set_style() below emits style-changed on the panel, which calls back in here.
    if (!this._glass || this._applyingLayout) return;
    if (this._menuActive()) {
      // A menu click changes pseudo-classes; defer our style writes until it closes.
      this._layoutDeferred = true;
      return;
    }
    this._applyingLayout = true;
    try {
      const panel = Main.panel as any;
      const margin = this._margin = this._insets('margin');
      const padding = this._padding = this._insets('padding');
      const top = margin.top + padding.top;
      const bottom = margin.bottom + padding.bottom;
      const own = (style: string | null) => style?.trim().replace(/;$/, '') || '';
      const withOwn = (style: string | null, extra: string) => (own(style) ? `${own(style)}; ${extra}` : extra);

      this._childrenStyles = this._childrenStyles.filter(([actor]) => isActorValid(actor));
      // Measure the theme's height with all of our styles removed.
      for (const [actor, original] of [...this._savedStyles, ...this._childrenStyles])
        this._setStyleIfChanged(actor, own(original));
      const themeHeight = panel.get_theme_node().get_height();
      const baseHeight = themeHeight > 0 ? themeHeight : panel.get_preferred_height(-1)[1];
      const totalHeight = baseHeight + top + bottom;

      for (const [actor, original] of this._savedStyles) {
        if (actor === panel) {
          this._setStyleIfChanged(actor, withOwn(original,
            `height: ${totalHeight}px; min-height: ${totalHeight}px; padding-top: 0px; padding-bottom: 0px;`));
          continue;
        }
        const leftInset = actor === panel._leftBox ? margin.left + padding.left : 0;
        const rightInset = actor === panel._rightBox ? margin.right + padding.right : 0;
        this._setStyleIfChanged(actor, withOwn(original,
          `height: ${totalHeight}px; padding: 0px ${rightInset}px 0px ${leftInset}px;`));

        for (const child of actor.get_children()) {
          if (!(child instanceof St.Widget)) continue;
          const target = this._findPanelButton(child) ?? child;
          if (target !== child) {
            child.reactive = true;
            this._setChildStyle(child, `height: ${totalHeight}px;`);
            this._setupContainerForwarding(child, target);
          }
          this._setChildStyle(target, `height: ${baseHeight}px; margin-top: ${top}px; margin-bottom: ${bottom}px;`);
        }
      }
      // Re-apply fixed dark text after layout/style rewrites (new children or theme changes).
      this._syncText();
    } finally {
      this._applyingLayout = false;
    }
  }

  private _findPanelButton(root: St.Widget): St.Widget | null {
    const queue: Clutter.Actor[] = [root];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current instanceof St.Widget && current.has_style_class_name('panel-button')) return current;
      queue.push(...current.get_children());
    }
    return null;
  }

  private _setChildStyle(actor: St.Widget, extra: string): void {
    let entry = this._childrenStyles.find(([a]) => a === actor);
    if (!entry) {
      entry = [actor, actor.get_style()];
      this._childrenStyles.push(entry);
    }
    const own = entry[1]?.trim().replace(/;$/, '');
    this._setStyleIfChanged(actor, own ? `${own}; ${extra}` : extra);
  }

  private _syncText(): void {
    // Locked Light Glass: keep text/icons consistently dark for readability on fixed light panel.
    this._text.stop();
    const dark = 'rgba(29, 29, 31, 0.90)';
    const roots = this._textRoots();
    for (const root of roots) this._applyFixedTextColor(root, dark);
  }

  private _applyFixedTextColor(actor: Clutter.Actor, color: string): void {
    if (!(actor instanceof St.Widget) || !isActorValid(actor)) return;
    // Apply to root and descendants commonly used by panel.
    const applyOne = (node: any) => {
      if (!(node instanceof St.Widget) || !isActorValid(node)) return;
      try {
        node.remove_style_class_name('liquid-glass-text-light');
        node.add_style_class_name('liquid-glass-text-dark');
        const own = (node.get_style() ?? '').trim().replace(/;$/, '');
        const prefix = own && !own.includes('liquid-glass-fixed-text')
          ? ''
          : '';
        // Avoid duplicating our own fixed style; keep existing inline style if present and append once.
        const existing = node.get_style() ?? '';
        if (!existing.includes('-st-icon-foreground-color: rgba(29, 29, 31, 0.90)')) {
          const base = existing.trim().replace(/;$/, '');
          const next = `${base ? `${base}; ` : ''}color: ${color} !important; -st-icon-style: symbolic; -st-icon-foreground-color: ${color} !important;`;
          node.set_style(next);
        } else {
          // Normalize to requested exact color if a previous value exists.
          const normalized = existing
            .replace(/color:\s*rgba\([^)]+\)\s*!important/g, `color: ${color} !important`)
            .replace(/-st-icon-foreground-color:\s*rgba\([^)]+\)\s*!important/g, `-st-icon-foreground-color: ${color} !important`);
          if (normalized !== existing) node.set_style(normalized);
        }
      } catch (_e) {}
    };

    const walk = (node: any) => {
      if (!node) return;
      applyOne(node);
      let children: any[] = [];
      try { children = node.get_children?.() ?? []; } catch (_e) { children = []; }
      for (const child of children) walk(child);
    };
    walk(actor);
  }

  private _textRoots(): Clutter.Actor[] {
    const panel = Main.panel as any;
    const roots: Clutter.Actor[] = [];
    for (const box of [panel._leftBox, panel._centerBox, panel._rightBox]) {
      if (box && isActorValid(box)) roots.push(box);
    }
    // Explicitly include common containers/labels when present (clock, status indicators).
    const status = panel?.statusArea ?? {};
    const extra = [
      status?.activities?.container,
      status?.dateMenu?.container ?? status?.dateMenu?.actor,
      status?.dateMenu?._clockDisplay,
      status?.quickSettings?.container ?? status?.quickSettings?.actor,
    ].filter(Boolean);
    for (const a of extra) {
      if (isActorValid(a)) roots.push(a);
    }
    return roots;
  }

  private _hasOpenMenu(): boolean {
    for (const menu of [...this._menus]) {
      try {
        if (!menu || this._destroyedObjects.has(menu)) { this._menus.delete(menu); continue; }
        if (!this._isLiveObj(menu)) { this._menus.delete(menu); continue; }
        // Accessing disposed GObjects can crash; guard tightly.
        if ((menu as any).isOpen) return true;
      } catch (_e) {
        // Disposed/invalid menu object.
        this._markDestroyed(menu);
        this._menus.delete(menu);
      }
    }
    return false;
  }

  // Visible child extent in bar coordinates.
  private _boxExtent(box: Clutter.Actor): number[] | null {
    let x0 = Infinity, x1 = -Infinity;
    const [bx] = box.get_position();
    for (const child of box.get_children()) {
      if (!child.visible || child.width < 1) continue;
      const alloc = child.get_allocation_box();
      x0 = Math.min(x0, bx + alloc.x1);
      x1 = Math.max(x1, bx + alloc.x2);
    }
    return x1 > x0 ? [x0, x1] : null;
  }

  // Sync the glass beneath the panel, hiding it with the bar.
  private _sync(): void {
    // Refresh the cached menu list occasionally so newly added menus are covered
    // without walking the panel children on every frame.
    if (++this._menuScanFrames >= 60) {
      this._menuScanFrames = 0;
      this._refreshMenuSet();
    }
    const menuActive = this._menuActive();
    // Modal overlays may suppress leave-event; reconcile hover each frame,
    // but never touch button pseudo-classes while a menu is being clicked.
    if (!menuActive) this._syncForwardedHover();
    const glass = this._glass!;
    const panelBox = Main.layoutManager.panelBox;
    const panel = Main.panel as any;
    const shown = panelBox.visible && panelBox.mapped && panel.mapped;
    if (!shown) {
      if (glass.visible) glass.hide();
      return;
    }
    // Freeze glass geometry/opacity too while a menu is open, so the compositor
    // is not rebinding the backdrop behind the panel mid-click.
    if (menuActive) return;
    // During startup, keep panel classes off until the clean activation pass applies them.
    if (this._startupReady && this._panelClassesApplied) {
      // no-op: class already applied once
    } else if (this._startupReady) {
      // First ready frame: show glass before applying transparent class.
      if (!glass.visible) glass.show();
      this._applyPanelClasses();
    }
    if (!glass.visible && this._startupReady) glass.show();
    glass.opacity = Math.round(panelBox.opacity * panel.opacity / 255);

    const [rawX, rawY] = panelBox.get_transformed_position();
    const width = Math.round(panelBox.width);
    const height = Math.round(panel.height);
    if (!Number.isFinite(rawX) || !Number.isFinite(rawY) || width < 1 || height < 1) return;
    // Avoid subpixel/1px jitter causing blur redraw/blink on side islands.
    const x = Math.round(rawX);
    const y = Math.round(rawY);

    const { top, bottom } = this._margin;
    const pillHeight = height - top - bottom;
    const left = this._margin.left, right = width - this._margin.right;
    const rects: number[][] = [];
    const textAnimating = this._style === 'islands' && this._text.isAnimating();
    const menuOpen = this._hasOpenMenu();
    // Already covered by menuActive above; kept for the hold-frames counter.
    if (textAnimating || menuOpen) this._islandGeometryHoldFrames = Math.max(this._islandGeometryHoldFrames, menuOpen ? 8 : 4);
    else if (this._islandGeometryHoldFrames > 0) this._islandGeometryHoldFrames--;
    const holdIslandGeometry = textAnimating || menuOpen || this._islandGeometryHoldFrames > 0;
    if (this._style === 'pill') {
      rects.push([left, top, right - left, pillHeight]);
    } else if (holdIslandGeometry && this._lastIslandRects.length > 0) {
      // Text tweens/menu open states can briefly disturb allocations; hold island geometry steady until they settle.
      rects.push(...this._lastIslandRects.map(rect => [...rect]));
    } else {
      for (const box of [panel._leftBox, panel._centerBox, panel._rightBox]) {
        const extent = this._boxExtent(box);
        if (!extent) continue;
        const x0 = Math.max(extent[0] - this._padding.left, left);
        const x1 = Math.min(extent[1] + this._padding.right, right);
        if (x1 > x0) rects.push([x0, top, x1 - x0, pillHeight]);
      }
    }
    if (this._style === 'islands' && !holdIslandGeometry) {
      this._lastIslandRects = rects.map(rect => [...rect]);
    } else if (this._style === 'islands' && this._lastIslandRects.length === 0 && rects.length > 0) {
      this._lastIslandRects = rects.map(rect => [...rect]);
    }

    const key = `${x},${y},${width},${height},${rects.flat().join(',')}`;
    if (key !== this._lastKey) {
      this._lastKey = key;
      glass.set_position(x, y);
      glass.set_size(width, height + SHADOW_ROOM);
      glass.setResolution(width, height + SHADOW_ROOM);
      const p = SHADER_PADDING;
      if (this._style === 'pill') {
        const [rx, ry, rw, rh] = rects[0];
        glass.setGlassGeometry(rx - p, ry - p, rw + p * 2, rh + p * 2);
      } else {
        const regions: GlassRegion[] = rects.map(([rx, ry, rw, rh]) => ({
          x: rx - p, y: ry - p, w: rw + p * 2, h: rh + p * 2, tintR: 1, tintG: 1, tintB: 1,
        }));
        glass.setGlassRegions(regions);
        glass.setGlassGeometry(0, 0, width, height);
      }
      this._text.invalidate();
    }
    glass.syncSources();
  }

  private _remove(): void {
    this._cancelStartupSync();
    this._clearMenuResume();
    this._menuPressActive = false;
    this._layoutDeferred = false;
    this._menuScanFrames = 0;
    this._disconnectMenuSignals();
    this._menus.clear();
    stopStageLoop(this._frameSignalSlot, this._frameSlot);
    this._text.clear();
    const glass = this._glass;
    this._glass = null;
    this._disconnectBoxSignals();
    this._disconnectContainerSignals();
    // Disconnect any destroy watchers we attached to cached panel actors/buttons/menus.
    for (const [obj, id] of [...this._destroyWatchIds.entries()]) {
      this._safeDisconnect(obj, id);
      this._destroyWatchIds.delete(obj);
    }
    if (glass) {
      try { glass.cleanup(); } catch (_e) {}
      try { if (isActorValid(glass)) glass.destroy(); } catch (_e) {}
    }
    // Always clear the pair together so switching to top-bar-style=off cannot leave
    // half-applied transparent/topbar classes behind.
    try { (Main.panel as any).remove_style_class_name('liquid-glass-transparent'); } catch (_e) {}
    try { (Main.panel as any).remove_style_class_name('liquid-glass-topbar'); } catch (_e) {}
    this._panelClassesApplied = false;
    if (this._panelStyleId) {
      this._safeDisconnect(Main.panel as any, this._panelStyleId);
      this._panelStyleId = 0;
    }
    for (const [actor, style] of this._savedStyles) {
      try { if (isActorValid(actor)) this._setStyleIfChanged(actor, style); } catch (_e) {}
    }
    for (const [actor, style] of this._childrenStyles) {
      try { if (isActorValid(actor)) this._setStyleIfChanged(actor, style); } catch (_e) {}
    }
    this._savedStyles = [];
    this._childrenStyles = [];
    this._lastIslandRects = [];
    this._islandGeometryHoldFrames = 0;
    this._style = 'off';
  }

  cleanup(): void {
    this._cancelStartupSync();
    for (const id of this._settingsIds) this._settings.disconnect(id);
    this._settingsIds = [];
    this._remove();
  }

  private get _frameSlot() {
    return { get: () => this._frameSyncId, set: (id: number) => { this._frameSyncId = id; } };
  }

  private get _frameSignalSlot() {
    return { get: () => this._frameSignalId, set: (id: number) => { this._frameSignalId = id; } };
  }
}
