import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { DashManager } from './dockManager.js';
import { StandaloneDock } from './standaloneDock.js';
import type { IconStyler } from './iconStyle/iconStyler.js';
import type { Logger } from './logger.js';

const SEARCH_DELAY_MS = 2000;
const RESCAN_IDLE_TICKS = 2;
const RESCAN_INTERVAL_MS = 2000;

interface DockEntry {
  container: St.Widget;
  manager: DashManager;
  destroyId: number;
}

/**
 * Manages dock glass in two modes:
 * - standalone: creates Liquid Glass's own dock (GNOME Dash based) and applies glass/magnifier.
 * - dash-to-dock: finds Dash to Dock containers and applies glass/magnifier to them.
 */
export class DockWatcher {
  private _docks: DockEntry[] = [];
  private _searchId = 0;
  private _rescanId = 0;
  private _monitorsChangedId = 0;
  private _childAddedId = 0;
  private _modeSignalId = 0;
  private _standalone: StandaloneDock | null = null;

  constructor(private _path: string, private _settings: Gio.Settings, private _logger: Logger, private _icons: IconStyler) {}

  setup(): void {
    this._modeSignalId = this._settings.connect('changed::dock-mode', () => this._applyMode());
    this._monitorsChangedId = Main.layoutManager.connect('monitors-changed', () => {
      if (this._mode() === 'dash-to-dock') this._scheduleRescan();
    });
    this._childAddedId = Main.layoutManager.uiGroup.connect('child-added', (_group: Clutter.Actor, child: Clutter.Actor) => {
      if (this._mode() === 'dash-to-dock' && child.get_name() === 'dashtodockContainer') this._scheduleRescan();
    });
    this._applyMode();
  }

  cleanup(): void {
    if (this._modeSignalId) {
      try { this._settings.disconnect(this._modeSignalId); } catch (_e) {}
      this._modeSignalId = 0;
    }
    Main.layoutManager.disconnect(this._monitorsChangedId);
    Main.layoutManager.uiGroup.disconnect(this._childAddedId);
    this._stopDashToDockWatching();
    this._stopStandalone();
  }

  private _mode(): 'standalone' | 'dash-to-dock' {
    try {
      return this._settings.get_string('dock-mode') === 'dash-to-dock' ? 'dash-to-dock' : 'standalone';
    } catch (_e) {
      return 'standalone';
    }
  }

  private _applyMode(): void {
    this._stopDashToDockWatching();
    this._stopStandalone();
    if (this._mode() === 'standalone') {
      this._startStandalone();
    } else {
      this._startDashToDockWatching();
    }
  }

  private _startStandalone(): void {
    if (this._standalone) return;
    this._standalone = new StandaloneDock(this._path, this._settings, this._logger, this._icons);
    this._standalone.setup();
    this._logger.log('[Liquid Glass] Standalone dock enabled');
  }

  private _stopStandalone(): void {
    if (!this._standalone) return;
    this._standalone.cleanup();
    this._standalone = null;
  }

  private _startDashToDockWatching(): void {
    this._searchId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SEARCH_DELAY_MS, () => {
      this._searchId = 0;
      this._find();
      this._scheduleRescan();
      return GLib.SOURCE_REMOVE;
    });
  }

  private _stopDashToDockWatching(): void {
    if (this._searchId) GLib.Source.remove(this._searchId);
    this._searchId = 0;
    if (this._rescanId) GLib.Source.remove(this._rescanId);
    this._rescanId = 0;
    for (const entry of [...this._docks]) this._release(entry);
  }

  private _containers(): St.Widget[] {
    const found: St.Widget[] = [];
    const walk = (actor: Clutter.Actor) => {
      if (actor === global.window_group) return;
      if (actor instanceof St.Widget && actor.get_name() === 'dashtodockDashContainer') {
        found.push(actor);
        return;
      }
      for (const child of actor.get_children()) walk(child);
    };
    walk(Main.layoutManager.uiGroup);
    return found;
  }

  // True when a dock was found that had no glass yet.
  private _find(): boolean {
    let added = 0;
    for (const container of this._containers()) {
      if (this._docks.some(entry => entry.container === container)) continue;
      const manager = new DashManager(this._path, container, this._settings, this._logger);
      manager.setup();
      this._icons.watchDock(container);
      const entry: DockEntry = { container, manager, destroyId: 0 };
      entry.destroyId = container.connect('destroy', () => {
        entry.destroyId = 0;
        this._release(entry);
        this._scheduleRescan();
      });
      this._docks.push(entry);
      added++;
    }
    if (added > 0) this._logger.log(`[Liquid Glass] Dash to Dock containers with glass: ${this._docks.length}`);
    return added > 0;
  }

  private _release(entry: DockEntry): void {
    this._docks = this._docks.filter(e => e !== entry);
    if (entry.destroyId) {
      try { entry.container.disconnect(entry.destroyId); } catch (_e) {}
    }
    entry.destroyId = 0;
    entry.manager.cleanup();
    this._icons.unwatchDock(entry.container);
  }

  // Keeps looking until RESCAN_IDLE_TICKS scans in a row find nothing new.
  private _scheduleRescan(): void {
    if (this._mode() !== 'dash-to-dock') return;
    if (this._rescanId) GLib.Source.remove(this._rescanId);
    let idleTicks = 0;
    this._rescanId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RESCAN_INTERVAL_MS, () => {
      if (this._mode() !== 'dash-to-dock') { this._rescanId = 0; return GLib.SOURCE_REMOVE; }
      idleTicks = this._find() ? 0 : idleTicks + 1;
      if (idleTicks < RESCAN_IDLE_TICKS) return GLib.SOURCE_CONTINUE;
      this._rescanId = 0;
      return GLib.SOURCE_REMOVE;
    });
  }
}
