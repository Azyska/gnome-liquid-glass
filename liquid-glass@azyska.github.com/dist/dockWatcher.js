import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { DashManager } from './dockManager.js';
import { StandaloneDock } from './standaloneDock.js';
const SEARCH_DELAY_MS = 2000;
const RESCAN_IDLE_TICKS = 2;
const RESCAN_INTERVAL_MS = 2000;

/**
 * Manages dock glass in two modes:
 * - standalone: creates Liquid Glass's own dock (GNOME Dash based) and applies glass/magnifier.
 * - dash-to-dock: finds Dash to Dock containers and applies glass/magnifier to them.
 */
export class DockWatcher {
    _path;
    _settings;
    _logger;
    _icons;
    _docks = [];
    _searchId = 0;
    _rescanId = 0;
    _monitorsChangedId = 0;
    _childAddedId = 0;
    _modeSignalId = 0;
    _standalone = null;

    constructor(_path, _settings, _logger, _icons) {
        this._path = _path;
        this._settings = _settings;
        this._logger = _logger;
        this._icons = _icons;
    }

    setup() {
        this._modeSignalId = this._settings.connect('changed::dock-mode', () => this._applyMode());
        this._monitorsChangedId = Main.layoutManager.connect('monitors-changed', () => {
            if (this._mode() === 'dash-to-dock')
                this._scheduleRescan();
        });
        this._childAddedId = Main.layoutManager.uiGroup.connect('child-added', (_group, child) => {
            if (this._mode() === 'dash-to-dock' && child.get_name() === 'dashtodockContainer')
                this._scheduleRescan();
        });
        this._applyMode();
    }

    cleanup() {
        if (this._modeSignalId) {
            try {
                this._settings.disconnect(this._modeSignalId);
            }
            catch (_e) { }
            this._modeSignalId = 0;
        }
        Main.layoutManager.disconnect(this._monitorsChangedId);
        Main.layoutManager.uiGroup.disconnect(this._childAddedId);
        this._stopDashToDockWatching();
        this._stopStandalone();
    }

    _mode() {
        try {
            return this._settings.get_string('dock-mode') === 'dash-to-dock' ? 'dash-to-dock' : 'standalone';
        }
        catch (_e) {
            return 'standalone';
        }
    }

    _applyMode() {
        this._stopDashToDockWatching();
        this._stopStandalone();
        if (this._mode() === 'standalone') {
            this._startStandalone();
        }
        else {
            this._startDashToDockWatching();
        }
    }

    _startStandalone() {
        if (this._standalone)
            return;
        this._standalone = new StandaloneDock(this._path, this._settings, this._logger, this._icons);
        this._standalone.setup();
        this._logger.log('[Liquid Glass] Standalone dock enabled');
    }

    _stopStandalone() {
        if (!this._standalone)
            return;
        this._standalone.cleanup();
        this._standalone = null;
    }

    _startDashToDockWatching() {
        this._searchId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SEARCH_DELAY_MS, () => {
            this._searchId = 0;
            this._find();
            this._scheduleRescan();
            return GLib.SOURCE_REMOVE;
        });
    }

    _stopDashToDockWatching() {
        if (this._searchId)
            GLib.Source.remove(this._searchId);
        this._searchId = 0;
        if (this._rescanId)
            GLib.Source.remove(this._rescanId);
        this._rescanId = 0;
        for (const entry of [...this._docks])
            this._release(entry);
    }

    _containers() {
        const found = [];
        const walk = (actor) => {
            if (actor === global.window_group)
                return;
            if (actor instanceof St.Widget && actor.get_name() === 'dashtodockDashContainer') {
                found.push(actor);
                return;
            }
            for (const child of actor.get_children())
                walk(child);
        };
        walk(Main.layoutManager.uiGroup);
        return found;
    }

    // True when a dock was found that had no glass yet.
    _find() {
        let added = 0;
        for (const container of this._containers()) {
            if (this._docks.some(entry => entry.container === container))
                continue;
            const manager = new DashManager(this._path, container, this._settings, this._logger);
            manager.setup();
            this._icons.watchDock(container);
            const entry = { container, manager, destroyId: 0 };
            entry.destroyId = container.connect('destroy', () => {
                entry.destroyId = 0;
                this._release(entry);
                this._scheduleRescan();
            });
            this._docks.push(entry);
            added++;
        }
        if (added > 0)
            this._logger.log(`[Liquid Glass] Dash to Dock containers with glass: ${this._docks.length}`);
        return added > 0;
    }

    _release(entry) {
        this._docks = this._docks.filter(e => e !== entry);
        if (entry.destroyId) {
            try {
                entry.container.disconnect(entry.destroyId);
            }
            catch (_e) { }
        }
        entry.destroyId = 0;
        entry.manager.cleanup();
        this._icons.unwatchDock(entry.container);
    }

    // Keeps looking until RESCAN_IDLE_TICKS scans in a row find nothing new.
    _scheduleRescan() {
        if (this._mode() !== 'dash-to-dock')
            return;
        if (this._rescanId)
            GLib.Source.remove(this._rescanId);
        let idleTicks = 0;
        this._rescanId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RESCAN_INTERVAL_MS, () => {
            if (this._mode() !== 'dash-to-dock') {
                this._rescanId = 0;
                return GLib.SOURCE_REMOVE;
            }
            idleTicks = this._find() ? 0 : idleTicks + 1;
            if (idleTicks < RESCAN_IDLE_TICKS)
                return GLib.SOURCE_CONTINUE;
            this._rescanId = 0;
            return GLib.SOURCE_REMOVE;
        });
    }
}
