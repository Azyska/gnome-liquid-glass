import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {UIManager} from './dist/uiManager.js';
import {PanelMenuManager} from './dist/panelMenuManager.js';
import {BlurMyShellWatch} from './dist/blurMyShell.js';
import {DockWatcher} from './dist/dockWatcher.js';
import {NotificationManager} from './dist/notificationManager.js';
import {QuickSettingsManager} from './dist/quickSettingsManager.js';
import {OsdManager} from './dist/osdManager.js';
import {ApplicationManager} from './dist/applicationManager.js';
import {WindowListService} from './dist/windowListService.js';
import {TopBarManager} from './dist/topBarManager.js';
import {OverviewBlurManager} from './dist/overviewBlurManager.js';
import {DesktopLayer} from './dist/desktop/desktopLayer.js';
import {Launcher} from './dist/launcher/launcher.js';
import {IconStyler} from './dist/iconStyle/iconStyler.js';
import {Logger} from './dist/logger.js';
import {adaptiveColorTweener} from './dist/animation/colors.js';
import {installGlassDiagnostics, removeGlassDiagnostics} from './dist/diagnostics/glass.js';
import {DumpShortcut} from './dist/diagnostics/dumpShortcut.js';
import {setUtilsLogger} from './dist/diagnostics/logging.js';
import {runtimeGate} from './dist/runtimeGate.js';

const QUICK_SETTINGS_DELAY_MS = 1500;

export default class LiquidGlassExtension extends Extension {
  enable() {
    // Must be set before Shell startup animation decides to show Overview.
    try { Main.layoutManager.startInOverview = false; } catch (_e) {}

    this._settings = this.getSettings();
    this._logger = new Logger(this._settings);
    // Modules without settings of their own log through the same
    // `output-logs`-gated logger.
    setUtilsLogger(this._logger);
    runtimeGate.setup();
    installGlassDiagnostics();

    // If Overview is already visible during startup, force desktop immediately.
    try {
      if (Main.layoutManager?._startingUp || Main.overview?.visible) {
        if (Main.overview?.visible) Main.overview.hide();
      }
    } catch (_e) {}

    // Startup deferral state (no overview.hide() hack; avoids black/overview blink).
    this._startupCompleteId = 0;
    this._startupHideIdleId = 0;
    this._startupDeferredId = 0;
    this._startupDeferredCompleteId = 0;
    this._startupDeferredQueue = [];

    const path = this.dir.get_path();

    this._uiManager = new UIManager(path, this._settings, this._logger);
    this._uiManager.setup();

    this._panelMenuManager = new PanelMenuManager(path, this._settings, this._logger);
    this._panelMenuManager.setup();

    this._topBarManager = new TopBarManager(path, this._settings, this._logger);
    this._topBarManager.setup();

    // Desktop can render first; overview blur is only needed when Overview opens.
    this._desktopLayer = new DesktopLayer(path, this._settings, this._logger, () => this.openPreferences());
    this._desktopLayer.setup();

    this._launcher = new Launcher(path, this._settings, this._logger, null);
    this._launcher.setup();

    this._blurMyShellWatch = new BlurMyShellWatch(this._settings, this._logger);
    this._blurMyShellWatch.setup();

    this._notificationManager = new NotificationManager(path, this._settings, this._logger);
    this._notificationManager.setup();

    this._osdManager = new OsdManager(path, this._settings, this._logger);
    this._osdManager.setup();

    this._applicationManager = new ApplicationManager(path, this._settings, this._logger);
    this._applicationManager.setup();

    // Lets the preferences window, which cannot use Meta or Shell, offer a
    // picker of the open windows.
    this._windowListService = new WindowListService(this._logger);
    this._windowListService.setup();

    // The shell adds some Quick Settings items asynchronously at startup, so
    // the menu is styled once they are in place.
    this._quickSettingsTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, QUICK_SETTINGS_DELAY_MS, () => {
      this._quickSettingsTimeoutId = 0;
      this._quickSettingsManager = new QuickSettingsManager(path, this._settings, this._logger);
      this._quickSettingsManager.setup();
      return GLib.SOURCE_REMOVE;
    });

    // Prepare lightweight overview blur manager now (setup() only connects signals),
    // but defer actual setup to after startup settles.
    this._overviewBlurManager = new OverviewBlurManager(this._settings, this._logger);

    // Defer heavier icon/dock work so login reaches desktop faster.
    this._deferWhenStartupIdle(() => {
      if (!this._settings || !this._logger) return;
      this._iconStyler = new IconStyler(path, this._settings, this._logger);
      this._iconStyler.setup();

      // Launcher can use icon styler after it exists (safe no-op if unavailable).
      try { this._launcher?._icons && null; } catch (_e) {}
      try { this._launcher && (this._launcher._icons = this._iconStyler); } catch (_e) {}

      this._dockWatcher = new DockWatcher(path, this._settings, this._logger, this._iconStyler);
      this._dockWatcher.setup();
    });

    this._deferWhenStartupIdle(() => {
      if (!this._overviewBlurManager) return;
      this._overviewBlurManager.setup();
    });

    this._dumpShortcut = new DumpShortcut(this._settings);
    this._dumpShortcut.setup();
  }

  disable() {
    this._clearStartupHideIdle();
    this._disconnectStartupComplete();
    this._clearStartupDeferred();

    this._dumpShortcut?.cleanup?.();
    this._dumpShortcut = null;

    // Shared state that no single manager owns.
    adaptiveColorTweener.stopAll();

    if (this._quickSettingsTimeoutId) {
      GLib.Source.remove(this._quickSettingsTimeoutId);
      this._quickSettingsTimeoutId = 0;
    }

    this._panelMenuManager.cleanup();
    this._panelMenuManager = null;

    this._topBarManager.cleanup();
    this._topBarManager = null;

    this._overviewBlurManager?.cleanup();
    this._overviewBlurManager = null;

    this._desktopLayer.cleanup();
    this._desktopLayer = null;

    this._launcher.cleanup();
    this._launcher = null;

    this._blurMyShellWatch.cleanup();
    this._blurMyShellWatch = null;

    this._uiManager.cleanup();
    this._uiManager = null;

    this._quickSettingsManager?.cleanup();
    this._quickSettingsManager = null;

    // Before the icon styler, which the docks' icons are watched by.
    this._dockWatcher?.cleanup?.();
    this._dockWatcher = null;

    this._iconStyler?.cleanup?.();
    this._iconStyler = null;

    this._notificationManager.cleanup();
    this._notificationManager = null;

    this._osdManager.cleanup();
    this._osdManager = null;

    this._applicationManager.cleanup();
    this._applicationManager = null;

    this._windowListService.cleanup();
    this._windowListService = null;

    removeGlassDiagnostics();
    runtimeGate.cleanup();
    setUtilsLogger(null);
    this._logger.cleanup();
    this._logger = null;
    this._settings = null;
  }

  _clearStartupHideIdle() {
    if (this._startupHideIdleId) {
      try { GLib.Source.remove(this._startupHideIdleId); } catch (_e) {}
      this._startupHideIdleId = 0;
    }
  }

  _disconnectStartupComplete() {
    if (this._startupCompleteId) {
      try { Main.layoutManager.disconnect(this._startupCompleteId); } catch (_e) {}
      this._startupCompleteId = 0;
    }
  }

  _clearStartupDeferred() {
    if (this._startupDeferredId) {
      try { GLib.Source.remove(this._startupDeferredId); } catch (_e) {}
      this._startupDeferredId = 0;
    }
    if (this._startupDeferredCompleteId) {
      try { Main.layoutManager.disconnect(this._startupDeferredCompleteId); } catch (_e) {}
      this._startupDeferredCompleteId = 0;
    }
    this._startupDeferredQueue = [];
  }

  _queueStartupDeferred(fn) {
    if (typeof fn !== 'function') return;
    if (!this._startupDeferredQueue) this._startupDeferredQueue = [];
    this._startupDeferredQueue.push(fn);

    if (this._startupDeferredId) return;
    this._startupDeferredId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
      this._startupDeferredId = 0;
      const queue = this._startupDeferredQueue || [];
      this._startupDeferredQueue = [];
      for (const task of queue) {
        try { task(); } catch (_e) {}
      }
      return GLib.SOURCE_REMOVE;
    });
  }

  _deferWhenStartupIdle(fn) {
    if (typeof fn !== 'function') return;
    const startingUp = !!(Main.layoutManager?._startingUp);
    if (!startingUp) {
      this._queueStartupDeferred(fn);
      return;
    }

    this._startupDeferredQueue = this._startupDeferredQueue || [];
    this._startupDeferredQueue.push(fn);
    if (this._startupDeferredCompleteId) return;

    // Run queued deferred work once after startup-complete, in an idle callback.
    try {
      this._startupDeferredCompleteId = Main.layoutManager.connect('startup-complete', () => {
        if (this._startupDeferredCompleteId) {
          try { Main.layoutManager.disconnect(this._startupDeferredCompleteId); } catch (_e) {}
          this._startupDeferredCompleteId = 0;
        }
        // Keep actual work out of startup animation frame.
        this._queueStartupDeferred(() => {
          const queue = this._startupDeferredQueue || [];
          this._startupDeferredQueue = [];
          for (const task of queue) {
            try { task(); } catch (_e) {}
          }
        });
      });
    } catch (_e) {
      this._startupDeferredCompleteId = 0;
      this._queueStartupDeferred(fn);
    }
  }


}
