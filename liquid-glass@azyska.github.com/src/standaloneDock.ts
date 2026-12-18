import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { Dash } from 'resource:///org/gnome/shell/ui/dash.js';

import { DashManager } from './dockManager.js';
import { startStageLoop, stopStageLoop } from './animation/frameLoops.js';
import { isActorValid } from './actors/lifecycle.js';
import type { IconStyler } from './iconStyle/iconStyler.js';
import type { Logger } from './logger.js';

type DockPosition = 'bottom' | 'left' | 'right';
type AutohideMode = 'always-visible' | 'autohide' | 'intellihide';

const HIDE_DELAY_MS = 250;
const SHOW_DELAY_MS = 80;
const EDGE_PRESSURE_PX = 2;
const ANIMATION_TIME = 180;

export class StandaloneDock {
  private _container: St.BoxLayout | null = null;
  private _dash: any = null;
  private _glass: DashManager | null = null;
  private _pressureBarrier: any = null;
  private _barrier: any = null;
  private _actorSignals: { obj: any; id: number }[] = [];
  private _settingIds: number[] = [];
  private _globalSignals: { obj: any; id: number }[] = [];
  private _hideTimeoutId = 0;
  private _showTimeoutId = 0;
  private _stageSignal = 0;
  private _frameId = 0;
  private _shown = true;
  private _hovered = false;
  private _destroyed = false;
  private _overviewDashWasVisible: boolean | null = null;

  constructor(
    private _path: string,
    private _settings: Gio.Settings,
    private _logger: Logger,
    private _icons: IconStyler,
  ) {}

  setup(): void {
    this._create();
    this._connectSettings();
    this._connectDesktopSignals();
    this._hideOverviewDash();
    this._updatePositionAndSize();
    this._updateVisibility(true);
  }

  cleanup(): void {
    this._destroyed = true;
    this._clearTimers();
    this._stopMonitorLoop();
    for (const id of this._settingIds) {
      try { this._settings.disconnect(id); } catch (_e) {}
    }
    this._settingIds = [];
    for (const { obj, id } of this._globalSignals) {
      try { obj?.disconnect?.(id); } catch (_e) {}
    }
    this._globalSignals = [];
    for (const { obj, id } of this._actorSignals) {
      try { if (obj && id) obj.disconnect(id); } catch (_e) {}
    }
    this._actorSignals = [];
    this._removePressureBarrier();
    this._restoreOverviewDash();

    if (this._glass) {
      this._glass.cleanup();
      this._glass = null;
    }
    if (this._container) {
      if (this._icons && isActorValid(this._container)) this._icons.unwatchDock(this._container);
      try { Main.layoutManager.removeChrome(this._container); } catch (_e) {}
      try { this._container.destroy(); } catch (_e) {}
      this._container = null;
    }
    this._dash = null;
  }

  private get _frameSlot() { return { get: () => this._frameId, set: (id: number) => { this._frameId = id; } }; }
  private get _stageSlot() { return { get: () => this._stageSignal, set: (id: number) => { this._stageSignal = id; } }; }

  private _mode(): AutohideMode {
    const v = String(this._settings.get_string('dock-autohide-mode') || 'always-visible');
    if (v === 'autohide' || v === 'intellihide') return v;
    return 'always-visible';
  }

  private _position(): DockPosition {
    const v = String(this._settings.get_string('dock-position') || 'bottom');
    if (v === 'left' || v === 'right') return v;
    return 'bottom';
  }

  private _iconSize(): number {
    try { return Math.max(8, Math.min(96, this._settings.get_int('dock-icon-size'))); } catch (_e) { return 48; }
  }

  private _create(): void {
    const position = this._position();
    const vertical = position !== 'bottom';
    this._container = new St.BoxLayout({
      name: 'liquid-glass-standalone-dock',
      reactive: true,
      track_hover: true,
      can_focus: false,
      vertical,
      x_align: Clutter.ActorAlign.CENTER,
      y_align: Clutter.ActorAlign.CENTER,
      x_expand: false,
      y_expand: false,
      clip_to_allocation: false,
    });
    this._container.add_style_class_name('liquid-glass-standalone-dock');

    // Dash expects icon size in constructor; rebuild when size changes.
    this._dash = new Dash();
    try { (this._dash as any).setIconSize?.(this._iconSize()); } catch (_e) {}
    try {
      (this._dash as any).x_expand = false;
      (this._dash as any).y_expand = false;
      (this._dash as any).clip_to_allocation = false;
    } catch (_e) {}
    // Ensure dash fills our container.
    this._container.add_child(this._dash);

    Main.layoutManager.addChrome(this._container, {
      affectsStruts: this._mode() === 'always-visible',
      trackFullscreen: true,
    });
    // Keep above windows but below modal/overview chrome where appropriate.
    Main.layoutManager.uiGroup.set_child_above_sibling(this._container, global.window_group);

    this._actorSignals.push({ obj: this._container, id: this._container.connect('notify::hover', () => this._onHoverChanged()) });
    this._actorSignals.push({ obj: this._container, id: this._container.connect('enter-event', () => { this._hovered = true; this._onHoverChanged(); return Clutter.EVENT_PROPAGATE; }) });
    this._actorSignals.push({ obj: this._container, id: this._container.connect('leave-event', () => { this._hovered = false; this._onHoverChanged(); return Clutter.EVENT_PROPAGATE; }) });

    this._glass = new DashManager(this._path, this._container, this._settings, this._logger);
    this._glass.setup();
    this._icons.watchDock(this._container);

    // Dash computes layout based on max size; set it now and refresh icons.
    this._updatePositionAndSize();
    GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
      if (this._destroyed || !this._container) return GLib.SOURCE_REMOVE;
      this._updatePositionAndSize();
      this._refreshDashIcons();
      return GLib.SOURCE_REMOVE;
    });
  }

  private _connectSettings(): void {
    this._settingIds.push(this._settings.connect('changed::dock-position', () => { this._rebuildForLayout(); }));
    this._settingIds.push(this._settings.connect('changed::dock-icon-size', () => { this._rebuildForLayout(); }));
    this._settingIds.push(this._settings.connect('changed::dock-autohide-mode', () => { this._updateChromeMode(); this._updateVisibility(true); }));
    this._settingIds.push(this._settings.connect('changed::dock-margin-bottom', () => this._updatePositionAndSize()));
  }

  private _connectDesktopSignals(): void {
    const add = (obj: any, sig: string, cb: (...args: any[]) => void) => {
      try { this._globalSignals.push({ obj, id: obj.connect(sig, cb) }); } catch (_e) {}
    };
    add(Main.layoutManager, 'monitors-changed', () => this._updatePositionAndSize());
    add(Main.overview, 'showing', () => this._hideForOverview(true));
    add(Main.overview, 'hiding', () => this._updateVisibility(false));
    add(Main.overview, 'hidden', () => this._updateVisibility(false));
    try { add(global.window_manager, 'switch-workspace', () => this._updateVisibility(false)); } catch (_e) {}
    add(global.display, 'restacked', () => this._updateVisibility(false));
    add(global.display, 'notify::focus-window', () => this._updateVisibility(false));
  }

  private _rebuildForLayout(): void {
    // Recreate to keep Dash orientation/icon size clean.
    if (this._destroyed) return;
    const wasShown = this._shown;
    const old = this._container;
    this._stopMonitorLoop();
    this._clearTimers();
    for (const { obj, id } of this._actorSignals) {
      try { if (obj && id) obj.disconnect(id); } catch (_e) {}
    }
    this._actorSignals = [];
    if (this._glass) { this._glass.cleanup(); this._glass = null; }
    if (old) {
      this._icons.unwatchDock(old);
      try { Main.layoutManager.removeChrome(old); } catch (_e) {}
      try { old.destroy(); } catch (_e) {}
    }
    this._container = null;
    this._dash = null;
    this._create();
    this._updatePositionAndSize();
    this._shown = wasShown;
    this._updateVisibility(true);
  }

  private _updateChromeMode(): void {
    if (!this._container) return;
    try {
      Main.layoutManager.removeChrome(this._container);
    } catch (_e) {}
    Main.layoutManager.addChrome(this._container, {
      affectsStruts: this._mode() === 'always-visible',
      trackFullscreen: true,
    });
    Main.layoutManager.uiGroup.set_child_above_sibling(this._container, global.window_group);
  }

  private _monitor() {
    return Main.layoutManager.primaryMonitor ?? Main.layoutManager.monitors[0];
  }

  private _updatePositionAndSize(): void {
    if (!this._container || !isActorValid(this._container)) return;
    const monitor = this._monitor();
    if (!monitor) return;
    const pos = this._position();
    const margin = Math.max(0, Number(this._settings.get_int('dock-margin-bottom') || 0));
    const vertical = pos !== 'bottom';

    try { (this._container as any).vertical = vertical; } catch (_e) {}
    try { this._container.clip_to_allocation = false; } catch (_e) {}
    try { (this._container as any).x_expand = false; } catch (_e) {}
    try { (this._container as any).y_expand = false; } catch (_e) {}

    if (this._dash && isActorValid(this._dash)) {
      try { (this._dash as any).clip_to_allocation = false; } catch (_e) {}
      try { (this._dash as any).x_expand = false; } catch (_e) {}
      try { (this._dash as any).y_expand = false; } catch (_e) {}
      try { (this._dash as any)?.setIconSize?.(this._iconSize()); } catch (_e) {}

      // Give Dash an explicit max size so it lays out icons outside Overview.
      const maxW = vertical ? Math.max(72, Math.round(monitor.width * 0.35)) : Math.max(200, Math.round(monitor.width * 0.9));
      const maxH = vertical ? Math.max(200, Math.round(monitor.height * 0.9)) : Math.max(72, Math.round(monitor.height * 0.25));
      try { (this._dash as any)?.setMaxSize?.(maxW, maxH); } catch (_e) {}
      // Some GNOME versions expose width/height props for dash container.
      try {
        if (vertical) (this._dash as any).height = maxH;
        else (this._dash as any).width = maxW;
      } catch (_e) {}
      // Keep icons natural (no shell icon plate/shadow styling from theme).
      try { (this._dash as any)?.add_style_class_name?.('liquid-glass-standalone-dock'); } catch (_e) {}

      this._refreshDashIcons();

      // Let the dash compute its preferred size. Keep padding tight/symmetric.
      try { this._container.set_style('padding: 4px;'); } catch (_e) {}
      let natW = 72;
      let natH = 72;
      try { [, natW] = this._container.get_preferred_width(-1); } catch (_e) {}
      try { [, natH] = this._container.get_preferred_height(vertical ? maxH : -1); } catch (_e) {}
      // Clamp to actual content width so background glass hugs icon row (no oversized side gaps).
      const w = Math.max(72, Math.min(Math.ceil(natW || 72), maxW));
      const h = Math.max(56, Math.min(Math.ceil(natH || 72), maxH));

      let x = monitor.x + Math.round((monitor.width - w) / 2);
      let y = monitor.y + monitor.height - h - margin;
      if (pos === 'left') {
        x = monitor.x + margin;
        y = monitor.y + Math.round((monitor.height - h) / 2);
      } else if (pos === 'right') {
        x = monitor.x + monitor.width - w - margin;
        y = monitor.y + Math.round((monitor.height - h) / 2);
      }

      try { this._container.set_position(x, y); } catch (_e) {}
      try { this._container.set_size(w, h); } catch (_e) {}
    } else {
      // No dash yet; keep container minimally positioned to avoid layout exceptions.
      try { this._container.set_position(monitor.x, monitor.y + monitor.height - 80); } catch (_e) {}
      try { this._container.set_size(72, 56); } catch (_e) {}
    }

    this._installPressureBarrier();
    this._updateVisibility(false);
  }

  private _installPressureBarrier(): void {
    // Minimal hover trigger: use pointer proximity checks in a stage loop when autohide is enabled.
    this._removePressureBarrier();
    this._startMonitorLoopIfNeeded();
  }

  private _removePressureBarrier(): void {
    if (this._barrier) {
      try { this._pressureBarrier?.removeBarrier?.(this._barrier); } catch (_e) {}
      try { this._barrier.destroy?.(); } catch (_e) {}
      this._barrier = null;
    }
    this._pressureBarrier = null;
  }

  private _startMonitorLoopIfNeeded(): void {
    const mode = this._mode();
    if (mode === 'always-visible') {
      this._stopMonitorLoop();
      return;
    }
    if (this._stageSignal !== 0 || this._frameId !== 0) return;
    startStageLoop(this._stageSlot, this._frameSlot, () => this._monitorTick());
  }

  private _stopMonitorLoop(): void {
    stopStageLoop(this._stageSlot, this._frameSlot);
  }

  private _monitorTick(): void {
    if (this._destroyed || !this._container || !isActorValid(this._container)) return;
    this._hideOverviewDash();
    const mode = this._mode();
    if (mode === 'always-visible') {
      this._showDock();
      this._stopMonitorLoop();
      return;
    }
    if (Main.overview.visible) {
      this._showDock();
      return;
    }
    const [px, py] = global.get_pointer();
    const near = this._isPointerNearDock(px, py);
    const over = this._isPointerOverDock(px, py) || this._container.hover;
    if (over || near) {
      this._queueShow();
    } else if (mode === 'autohide') {
      this._queueHide();
    } else {
      // intellihide
      if (this._windowsOverlapDock()) this._queueHide();
      else this._queueShow();
    }
  }

  private _isPointerOverDock(px: number, py: number): boolean {
    if (!this._container || !isActorValid(this._container)) return false;
    const [ax, ay] = this._container.get_transformed_position();
    const [aw, ah] = this._container.get_transformed_size();
    return px >= ax && px <= ax + aw && py >= ay && py <= ay + ah;
  }

  private _isPointerNearDock(px: number, py: number): boolean {
    const monitor = this._monitor();
    if (!monitor) return false;
    const pos = this._position();
    const threshold = 4;
    if (pos === 'bottom') return py >= monitor.y + monitor.height - threshold && px >= monitor.x && px <= monitor.x + monitor.width;
    if (pos === 'left') return px <= monitor.x + threshold && py >= monitor.y && py <= monitor.y + monitor.height;
    return px >= monitor.x + monitor.width - threshold && py >= monitor.y && py <= monitor.y + monitor.height;
  }

  private _windowsOverlapDock(): boolean {
    if (!this._container || !isActorValid(this._container)) return false;
    const monitor = this._monitor();
    if (!monitor) return false;
    const [ax, ay] = this._container.get_transformed_position();
    const [aw, ah] = this._container.get_transformed_size();
    const dockRect = { x: Math.round(ax), y: Math.round(ay), width: Math.max(1, Math.round(aw)), height: Math.max(1, Math.round(ah)) };
    const workspace = global.workspace_manager.get_active_workspace();
    if (!workspace) return false;
    const windows = workspace.list_windows().filter(w =>
      w && !w.minimized && w.get_window_type() === Meta.WindowType.NORMAL && w.showing_on_its_workspace() && w.get_monitor() === Main.layoutManager.primaryIndex
    );
    for (const win of windows) {
      const rect = win.get_frame_rect();
      const overlap = rect.x < dockRect.x + dockRect.width &&
        rect.x + rect.width > dockRect.x &&
        rect.y < dockRect.y + dockRect.height &&
        rect.y + rect.height > dockRect.y;
      if (overlap) return true;
    }
    return false;
  }

  private _onHoverChanged(): void {
    this._hovered = !!this._container?.hover;
    if (this._mode() === 'always-visible') return;
    if (this._hovered) this._queueShow();
    else this._queueHide();
  }

  private _queueShow(): void {
    this._clearHideTimeout();
    if (this._shown) return;
    if (this._showTimeoutId) return;
    this._showTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SHOW_DELAY_MS, () => {
      this._showTimeoutId = 0;
      this._showDock();
      return GLib.SOURCE_REMOVE;
    });
  }

  private _queueHide(): void {
    this._clearShowTimeout();
    if (!this._shown) return;
    if (this._hideTimeoutId) return;
    this._hideTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HIDE_DELAY_MS, () => {
      this._hideTimeoutId = 0;
      const [px, py] = global.get_pointer();
      if (this._hovered || this._isPointerOverDock(px, py)) return GLib.SOURCE_REMOVE;
      if (this._mode() === 'intellihide' && !this._windowsOverlapDock()) return GLib.SOURCE_REMOVE;
      this._hideDock();
      return GLib.SOURCE_REMOVE;
    });
  }

  private _clearTimers(): void { this._clearHideTimeout(); this._clearShowTimeout(); }
  private _clearHideTimeout(): void { if (this._hideTimeoutId) { GLib.Source.remove(this._hideTimeoutId); this._hideTimeoutId = 0; } }
  private _clearShowTimeout(): void { if (this._showTimeoutId) { GLib.Source.remove(this._showTimeoutId); this._showTimeoutId = 0; } }

  private _hideForOverview(_showing: boolean): void {
    // Keep standalone dock as the single visible dock in overview.
    this._hideOverviewDash();
    this._clearTimers();
    this._showDock();
  }

  private _showDock(): void {
    if (!this._container || !isActorValid(this._container)) return;
    this._shown = true;
    this._container.visible = true;
    this._container.remove_all_transitions();
    const pos = this._position();
    const monitor = this._monitor();
    if (!monitor) return;
    const [w, h] = this._container.get_size();
    let x = this._container.x;
    let y = this._container.y;
    if (pos === 'bottom') y = monitor.y + monitor.height - h - Math.max(0, this._settings.get_int('dock-margin-bottom') || 0);
    if (pos === 'left') x = monitor.x + Math.max(0, this._settings.get_int('dock-margin-bottom') || 0);
    if (pos === 'right') x = monitor.x + monitor.width - w - Math.max(0, this._settings.get_int('dock-margin-bottom') || 0);
    (this._container as any).ease({ x, y, opacity: 255, duration: ANIMATION_TIME, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
  }

  private _hideDock(): void {
    if (!this._container || !isActorValid(this._container)) return;
    if (this._mode() === 'always-visible') { this._showDock(); return; }
    this._shown = false;
    const pos = this._position();
    const monitor = this._monitor();
    if (!monitor) { this._container.visible = false; return; }
    const [w, h] = this._container.get_size();
    let x = this._container.x;
    let y = this._container.y;
    if (pos === 'bottom') y = monitor.y + monitor.height + 8;
    if (pos === 'left') x = monitor.x - w - 8;
    if (pos === 'right') x = monitor.x + monitor.width + 8;
    this._container.remove_all_transitions();
    (this._container as any).ease({ x, y, opacity: 0, duration: ANIMATION_TIME, mode: Clutter.AnimationMode.EASE_OUT_QUAD, onComplete: () => {
      if (!this._shown && this._container && isActorValid(this._container)) this._container.visible = false;
    }});
  }

  private _refreshDashIcons(): void {
    if (!this._dash) return;
    try {
      const iconSize = this._iconSize();
      (this._dash as any)?.setIconSize?.(iconSize);
      // Sync internal icon size field if present (GNOME Dash implementation detail).
      if (typeof (this._dash as any)._iconSize === 'number') (this._dash as any)._iconSize = iconSize;
      (this._dash as any)?._redisplay?.();
      (this._dash as any)?._queueRedisplay?.();
      // Ensure show-apps button is visible and not clipped.
      const showApps = (this._dash as any)?.showAppsButton;
      if (showApps?.show) showApps.show();
    } catch (_e) {}
  }

  private _updateVisibility(immediate: boolean): void {
    if (!this._container) return;
    this._hideOverviewDash();
    const mode = this._mode();
    this._startMonitorLoopIfNeeded();
    if (mode === 'always-visible') {
      this._clearTimers();
      this._showDock();
      return;
    }
    // In standalone mode keep the same glass dock visible in overview to avoid
    // showing GNOME's non-glass dash (and its different icon sizing/zoom).
    if (Main.overview.visible) {
      this._showDock();
      return;
    }
    if (immediate) {
      const [px, py] = global.get_pointer();
      const shouldShow = this._isPointerOverDock(px, py) || this._isPointerNearDock(px, py) || (mode === 'intellihide' && !this._windowsOverlapDock());
      if (shouldShow) this._showDock(); else this._hideDock();
      return;
    }
    // Let monitor loop decide.
  }

  private _hideOverviewDash(): void {
    try {
      const dash = (Main.overview as any)?.dash;
      if (!dash || !isActorValid(dash)) return;
      if (this._overviewDashWasVisible === null) this._overviewDashWasVisible = !!dash.visible;
      dash.hide();
      dash.set_height?.(0);
      dash.set_opacity?.(0);
      dash.set_style?.('opacity: 0; min-height: 0px; max-height: 0px; margin: 0; padding: 0;');
    } catch (_e) {}
  }

  private _restoreOverviewDash(): void {
    try {
      const dash = (Main.overview as any)?.dash;
      if (!dash || !isActorValid(dash)) return;
      if (this._overviewDashWasVisible !== false) dash.show();
      dash.set_opacity?.(255);
      dash.set_style?.('');
      this._overviewDashWasVisible = null;
    } catch (_e) {}
  }
}
