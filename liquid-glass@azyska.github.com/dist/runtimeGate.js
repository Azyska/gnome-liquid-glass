import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import Gio from 'gi://Gio';

function actorOnMonitor(actor, monitorIndex) {
    try {
        if (!actor || !actor.get_transformed_extents)
            return monitorIndex === (Main.layoutManager.primaryIndex ?? 0);
        const ext = actor.get_transformed_extents();
        const r = ext?.get_bounding_box?.() ?? ext?.origin ? { x: ext.origin.x, y: ext.origin.y, width: ext.size.width, height: ext.size.height } : null;
        if (!r || !Number.isFinite(r.x) || !Number.isFinite(r.y))
            return monitorIndex === (Main.layoutManager.primaryIndex ?? 0);
        const cx = r.x + (r.width ?? 0) / 2;
        const cy = r.y + (r.height ?? 0) / 2;
        const idx = global.display.get_monitor_index_for_rect({ x: Math.round(cx), y: Math.round(cy), width: 1, height: 1 });
        return idx === monitorIndex;
    }
    catch (_e) {
        return monitorIndex === (Main.layoutManager.primaryIndex ?? 0);
    }
}

class RuntimeGate {
    _powerProfile = 'unknown';
    _powerVersion = 0;
    _powerProxy = null;
    _powerSignalId = 0;
    _upowerProxy = null;
    _upowerSignalId = 0;

    get isLocked() {
        return !!(Main.sessionMode?.isLocked || Main.screenShield?.locked || Main.screenShield?.active);
    }

    get powerProfile() {
        return this._powerProfile;
    }

    get powerSaver() {
        return this._powerProfile === 'power-saver';
    }

    get blurDownscaleOverride() {
        // Force a cheaper blur while saving power (runtime-only, does not touch GSettings).
        return this.powerSaver ? 4 : null;
    }

    get adaptiveSamplingMultiplier() {
        return this.powerSaver ? 2 : 1;
    }

    get animationIntervalFloorMs() {
        // Keep visuals the same but avoid extra wakeups on power saver.
        return this.powerSaver ? 33 : 0;
    }

    get powerVersion() { return this._powerVersion; }

    monitorHasFullscreen(monitorIndex) {
        try {
            if (Main.overview?.visible)
                return false;
            if (typeof global.display?.get_monitor_in_fullscreen === 'function')
                return !!global.display.get_monitor_in_fullscreen(monitorIndex);
            const ws = global.workspace_manager?.get_active_workspace?.();
            if (!ws)
                return false;
            return ws.list_windows().some((w) => {
                try {
                    return w?.monitor === monitorIndex && w?.is_fullscreen?.() && w?.showing_on_its_workspace?.();
                }
                catch (_e) {
                    return false;
                }
            });
        }
        catch (_e) {
            return false;
        }
    }

    shouldSuspendSurface(actor, monitorIndex) {
        if (this.isLocked)
            return true;
        const idx = monitorIndex ?? Main.layoutManager.primaryIndex ?? 0;
        if (!this.monitorHasFullscreen(idx))
            return false;
        // Suspend only when the surface belongs to the fullscreen monitor.
        return actorOnMonitor(actor, idx);
    }

    // For desktop/widgets on primary monitor.
    shouldSuspendDesktop() {
        return this.shouldSuspendSurface(null, Main.layoutManager.primaryIndex ?? 0);
    }

    setup() {
        this._setupPowerProfiles();
        this._setupUPowerFallback();
    }

    cleanup() {
        if (this._powerProxy && this._powerSignalId) {
            try {
                this._powerProxy.disconnect(this._powerSignalId);
            }
            catch (_e) { }
        }
        this._powerProxy = null;
        this._powerSignalId = 0;
        if (this._upowerProxy && this._upowerSignalId) {
            try {
                this._upowerProxy.disconnect(this._upowerSignalId);
            }
            catch (_e) { }
        }
        this._upowerProxy = null;
        this._upowerSignalId = 0;
        this._powerProfile = 'unknown';
    }

    _setPowerProfile(profile) {
        const next = (profile === 'power-saver' || profile === 'balanced' || profile === 'performance') ? profile : (profile ? 'unknown' : this._powerProfile);
        if (next !== this._powerProfile) {
            this._powerProfile = next;
            this._powerVersion++;
        }
    }

    _setupPowerProfiles() {
        try {
            const nodeInfo = Gio.DBusNodeInfo.new_for_xml(`
        <node>
          <interface name="net.hadess.PowerProfiles">
            <property name="ActiveProfile" type="s" access="readwrite"/>
          </interface>
        </node>`);
            const iface = nodeInfo.interfaces[0];
            this._powerProxy = new Gio.DBusProxy({
                g_connection: Gio.bus_get_sync(Gio.BusType.SYSTEM, null),
                g_name: 'net.hadess.PowerProfiles',
                g_object_path: '/net/hadess/PowerProfiles',
                g_interface_name: 'net.hadess.PowerProfiles',
                g_interface_info: iface,
            });
            this._powerProxy.init(null);
            const v = this._powerProxy.get_cached_property('ActiveProfile');
            this._setPowerProfile(v?.deepUnpack?.() ?? v);
            this._powerSignalId = this._powerProxy.connect('g-properties-changed', (_p, changed) => {
                const val = changed?.lookup_value?.('ActiveProfile', null);
                if (val)
                    this._setPowerProfile(val.deepUnpack());
            });
        }
        catch (_e) {
            this._powerProxy = null;
            this._powerSignalId = 0;
        }
    }

    _setupUPowerFallback() {
        if (this._powerProxy)
            return;
        try {
            const nodeInfo = Gio.DBusNodeInfo.new_for_xml(`
        <node>
          <interface name="org.freedesktop.UPower">
            <property name="OnBattery" type="b" access="read"/>
          </interface>
        </node>`);
            const iface = nodeInfo.interfaces[0];
            this._upowerProxy = new Gio.DBusProxy({
                g_connection: Gio.bus_get_sync(Gio.BusType.SYSTEM, null),
                g_name: 'org.freedesktop.UPower',
                g_object_path: '/org/freedesktop/UPower',
                g_interface_name: 'org.freedesktop.UPower',
                g_interface_info: iface,
            });
            this._upowerProxy.init(null);
            const read = () => {
                const v = this._upowerProxy?.get_cached_property('OnBattery');
                const onBattery = !!(v?.deepUnpack?.() ?? v);
                this._powerProfile = onBattery ? 'power-saver' : 'balanced';
            };
            read();
            this._upowerSignalId = this._upowerProxy.connect('g-properties-changed', () => read());
        }
        catch (_e) {
            this._upowerProxy = null;
            this._upowerSignalId = 0;
        }
    }
}

export const runtimeGate = new RuntimeGate();
