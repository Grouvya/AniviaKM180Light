import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';

import {
    LOGIND_BUS,
    LOGIND_MANAGER_IFACE,
    LOGIND_MANAGER_PATH,
    LogindLedController,
    checkSystemdServiceAsync,
    discoverKeyboards,
    getConfigDir,
    getSharedConfigRaw,
    isAutostartEnabled,
    readSharedConfig,
    resolveAppExecutable,
    setAutostart,
    setSystemdServiceAsync,
    writeSharedConfig,
} from './shared.js';

const SHOW_ONLY_ON = 1;
const SHOW_NEVER = 2;

const Km180Toggle = GObject.registerClass(
class Km180Toggle extends QuickSettings.QuickMenuToggle {
    _init(extension, settings, controller, onChangedCallback) {
        super._init({
            title: 'KM180 Light',
            subtitle: 'Checking...',
            toggleMode: true,
        });

        this._extension = extension;
        this._settings = settings;
        this._controller = controller;
        this._onChangedCallback = onChangedCallback;
        this._devices = [];
        this._deviceItems = new Map();
        this._updatingUi = false;
        this._syncingFromConfig = false;
        this._inFlightOps = 0;
        this._disabledIds = new Set();
        this._lastConfigRaw = '';
        this._configMonitor = null;
        this._configMonitorId = 0;
        this._serviceTickCounter = 0;

        this._iconOn = Gio.icon_new_for_string(
            `${extension.path}/icons/km180-light-on-symbolic.svg`
        );
        this._iconOff = Gio.icon_new_for_string(
            `${extension.path}/icons/km180-light-off-symbolic.svg`
        );
        this.gicon = this._iconOff;

        this.menu.setHeader(this._iconOn, 'Anivia KM180 Light', 'Keyboard Backlight Controller');

        // Quick Actions (full parity with GTK4 app Turn On / Turn Off buttons)
        const turnOnItem = new PopupMenu.PopupMenuItem('Turn All Keyboards On');
        turnOnItem.connect('activate', () => this.setSelectedState(true));
        this.menu.addMenuItem(turnOnItem);

        const turnOffItem = new PopupMenu.PopupMenuItem('Turn All Keyboards Off');
        turnOffItem.connect('activate', () => this.setSelectedState(false));
        this.menu.addMenuItem(turnOffItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem('Automation & Guard'));

        // Wayland Guard toggle
        this._guardItem = new PopupMenu.PopupSwitchMenuItem(
            'Wayland Guard (Keep Light On)',
            this._settings.get_boolean('keep-on')
        );
        this._guardItem.connect('toggled', (_item, state) => {
            if (this._updatingUi)
                return;
            this._settings.set_boolean('keep-on', state);
            this._lastConfigRaw = writeSharedConfig({
                keep_on: state,
                ...(state ? {desired_on: true} : {}),
            });
            if (state)
                this.setSelectedState(true);
        });
        this.menu.addMenuItem(this._guardItem);

        // Background systemd service toggle (parity with GTK4 app)
        this._bgServiceItem = new PopupMenu.PopupSwitchMenuItem(
            'Background Service (systemd)',
            false
        );
        this._bgServiceItem.connect('toggled', (_item, state) => {
            if (this._updatingUi)
                return;
            setSystemdServiceAsync(state, (ok, msg) => {
                if (!ok) {
                    this._updatingUi = true;
                    this._bgServiceItem.setToggleState(!state);
                    this._updatingUi = false;
                    Main.notify('Anivia KM180 Light', msg);
                    return;
                }
                if (state) {
                    this._syncingFromConfig = true;
                    this._settings.set_boolean('keep-on', true);
                    this._syncingFromConfig = false;
                    this._updatingUi = true;
                    this._guardItem.setToggleState(true);
                    this._updatingUi = false;
                    this._lastConfigRaw = writeSharedConfig({
                        bg_guard_enabled: true,
                        keep_on: true,
                        desired_on: true,
                    });
                    this.setSelectedState(true);
                } else {
                    this._lastConfigRaw = writeSharedConfig({bg_guard_enabled: false});
                }
            });
        });
        this.menu.addMenuItem(this._bgServiceItem);

        // Login autostart toggle (parity with GTK4 app)
        this._autostartItem = new PopupMenu.PopupSwitchMenuItem(
            'Turn On at Login (Autostart)',
            isAutostartEnabled()
        );
        this._autostartItem.connect('toggled', (_item, state) => {
            if (this._updatingUi)
                return;
            const ok = setAutostart(state);
            if (!ok) {
                this._updatingUi = true;
                this._autostartItem.setToggleState(!state);
                this._updatingUi = false;
                return;
            }
            this._syncingFromConfig = true;
            this._settings.set_boolean('turn-on-startup', state);
            this._syncingFromConfig = false;
            this._lastConfigRaw = writeSharedConfig({
                autostart_enabled: state,
                turn_on_startup: state,
            });
        });
        this.menu.addMenuItem(this._autostartItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem('Connected Keyboards'));

        this._devicesSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._devicesSection);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const refreshItem = new PopupMenu.PopupMenuItem('Refresh Keyboards');
        refreshItem.connect('activate', () => {
            this._devices = [];
            this.syncDevices(false);
            this._refreshServiceAndAutostartSwitches();
        });
        this.menu.addMenuItem(refreshItem);

        const openAppItem = new PopupMenu.PopupMenuItem('Open Anivia KM180 Light App');
        openAppItem.connect('activate', () => this._launchDesktopApp());
        this.menu.addMenuItem(openAppItem);

        const prefsItem = new PopupMenu.PopupMenuItem('Extension Settings');
        prefsItem.connect('activate', () => this._extension.openPreferences());
        this.menu.addMenuItem(prefsItem);

        this.connect('clicked', () => this.toggleSelected());

        // Bind GSettings changes -> UI + shared config.json (skip ping-pong when pulling from config.json)
        this._settingsSignalIds = [
            this._settings.connect('changed::keep-on', () => {
                const keepOn = this._settings.get_boolean('keep-on');
                this._updatingUi = true;
                this._guardItem.setToggleState(keepOn);
                this._updatingUi = false;
                if (!this._syncingFromConfig) {
                    this._lastConfigRaw = writeSharedConfig({
                        keep_on: keepOn,
                        ...(keepOn ? {desired_on: true} : {}),
                    });
                }
            }),
            this._settings.connect('changed::selected-usb-ids', () => {
                if (!this._syncingFromConfig) {
                    this._lastConfigRaw = writeSharedConfig({
                        selected_usb_ids: this._settings.get_strv('selected-usb-ids'),
                    });
                }
                this.syncDevices(true);
            }),
            this._settings.connect('changed::poll-interval-ms', () => {
                if (!this._syncingFromConfig) {
                    this._lastConfigRaw = writeSharedConfig({
                        poll_interval_ms: this._settings.get_int('poll-interval-ms'),
                    });
                }
            }),
            this._settings.connect('changed::show-indicator', () => {
                if (!this._syncingFromConfig) {
                    this._lastConfigRaw = writeSharedConfig({
                        show_indicator: this._settings.get_int('show-indicator'),
                    });
                }
            }),
            this._settings.connect('changed::turn-on-startup', () => {
                const startup = this._settings.get_boolean('turn-on-startup');
                if (!this._syncingFromConfig) {
                    this._lastConfigRaw = writeSharedConfig({turn_on_startup: startup});
                }
            }),
        ];

        this._setupConfigMonitor();
        this._syncFromSharedConfig(true);
        this._refreshServiceAndAutostartSwitches();
    }

    _setupConfigMonitor() {
        try {
            const dirPath = getConfigDir();
            GLib.mkdir_with_parents(dirPath, 0o755);
            const dirFile = Gio.File.new_for_path(dirPath);
            this._configMonitor = dirFile.monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._configMonitorId = this._configMonitor.connect('changed', (_mon, file, _other, eventType) => {
                if (!file || file.get_basename() !== 'config.json')
                    return;
                if (
                    eventType === Gio.FileMonitorEvent.CHANGES_DONE_HINT ||
                    eventType === Gio.FileMonitorEvent.CREATED ||
                    eventType === Gio.FileMonitorEvent.MOVED_IN
                ) {
                    this._syncFromSharedConfig(false);
                    this._refreshServiceAndAutostartSwitches();
                }
            });
        } catch {
            // Polling fallback still handles sync
        }
    }

    _refreshServiceAndAutostartSwitches() {
        const autoOn = isAutostartEnabled();
        this._updatingUi = true;
        this._autostartItem.setToggleState(autoOn);
        this._updatingUi = false;

        checkSystemdServiceAsync((available, active) => {
            if (!this._bgServiceItem)
                return;
            this._bgServiceItem.visible = available;
            if (available) {
                this._updatingUi = true;
                this._bgServiceItem.setToggleState(active);
                this._updatingUi = false;
            }
        });
    }

    _syncFromSharedConfig(force = false) {
        const raw = getSharedConfigRaw();
        if (!raw || (!force && raw === this._lastConfigRaw))
            return;
        this._lastConfigRaw = raw;

        let cfg;
        try {
            cfg = JSON.parse(raw);
            if (!cfg || typeof cfg !== 'object')
                return;
        } catch {
            return;
        }

        this._syncingFromConfig = true;
        this._updatingUi = true;
        try {
            if (typeof cfg.keep_on === 'boolean') {
                if (this._settings.get_boolean('keep-on') !== cfg.keep_on)
                    this._settings.set_boolean('keep-on', cfg.keep_on);
                this._guardItem.setToggleState(cfg.keep_on);
            }
            if (typeof cfg.turn_on_startup === 'boolean') {
                if (this._settings.get_boolean('turn-on-startup') !== cfg.turn_on_startup)
                    this._settings.set_boolean('turn-on-startup', cfg.turn_on_startup);
            }
            if (typeof cfg.autostart_enabled === 'boolean')
                this._autostartItem.setToggleState(cfg.autostart_enabled);
            if (typeof cfg.bg_guard_enabled === 'boolean' && this._bgServiceItem.visible)
                this._bgServiceItem.setToggleState(cfg.bg_guard_enabled);
            if (typeof cfg.poll_interval_ms === 'number') {
                const clamped = Math.min(5000, Math.max(200, Math.round(cfg.poll_interval_ms)));
                if (this._settings.get_int('poll-interval-ms') !== clamped)
                    this._settings.set_int('poll-interval-ms', clamped);
            }
            if (typeof cfg.show_indicator === 'number') {
                const clamped = Math.min(2, Math.max(0, Math.round(cfg.show_indicator)));
                if (this._settings.get_int('show-indicator') !== clamped)
                    this._settings.set_int('show-indicator', clamped);
            }
            if (Array.isArray(cfg.disabled_usb_ids)) {
                this._disabledIds = new Set(
                    cfg.disabled_usb_ids.filter(x => typeof x === 'string').map(x => x.toLowerCase())
                );
            }
            if (Array.isArray(cfg.selected_usb_ids)) {
                const incoming = cfg.selected_usb_ids
                    .filter(x => typeof x === 'string')
                    .map(x => x.toLowerCase())
                    .sort();
                const existing = this._settings.get_strv('selected-usb-ids')
                    .map(x => x.toLowerCase())
                    .sort();
                if (incoming.join(',') !== existing.join(','))
                    this._settings.set_strv('selected-usb-ids', incoming);
            }
        } finally {
            this._updatingUi = false;
            this._syncingFromConfig = false;
        }
        this._refreshServiceAndAutostartSwitches();
    }

    _launchDesktopApp() {
        const appSys = Shell.AppSystem.get_default();
        const app =
            appSys.lookup_app('anivia-km180-light.desktop') ||
            appSys.lookup_app('anivia-km180-light_anivia-km180-light.desktop');
        if (app) {
            app.activate();
            return;
        }
        const exe = resolveAppExecutable() || 'anivia-km180-light';
        try {
            Gio.Subprocess.new([exe, 'gui'], Gio.SubprocessFlags.NONE);
        } catch {
            Main.notify(
                'Anivia KM180 Light',
                'Desktop app not found in PATH. Install anivia-km180-light or open Extension Settings.'
            );
        }
    }

    _getSelectedDevices() {
        const selectedIds = this._settings.get_strv('selected-usb-ids').map(s => s.toLowerCase());
        if (selectedIds.length === 0)
            return this._devices;
        const matched = this._devices.filter(
            d => selectedIds.includes(d.usbId) || selectedIds.includes(d.ledName.toLowerCase())
        );
        return matched.length > 0 ? matched : this._devices;
    }

    toggleSelected() {
        const targets = this._getSelectedDevices();
        const anyOn = targets.some(d => d.isOn);
        this.setSelectedState(!anyOn);
    }

    setSelectedState(wantOn) {
        if (wantOn) {
            this._disabledIds.clear();
            this._lastConfigRaw = writeSharedConfig({
                desired_on: true,
                disabled_usb_ids: [],
            });
        } else {
            this._syncingFromConfig = true;
            if (this._settings.get_boolean('keep-on'))
                this._settings.set_boolean('keep-on', false);
            this._syncingFromConfig = false;
            this._updatingUi = true;
            this._guardItem.setToggleState(false);
            this._updatingUi = false;
            this._lastConfigRaw = writeSharedConfig({
                desired_on: false,
                keep_on: false,
            });
        }

        const targets = this._getSelectedDevices();
        if (targets.length === 0)
            return;

        this._inFlightOps += targets.length;
        for (const dev of targets) {
            this._controller.setBrightness(dev, wantOn, () => {
                this._inFlightOps = Math.max(0, this._inFlightOps - 1);
                if (this._inFlightOps === 0)
                    this.syncDevices(false);
            });
        }
    }

    syncDevices(enforceGuard = false) {
        if (this._inFlightOps > 0)
            return;

        this._syncFromSharedConfig(false);

        // Refresh autostart & systemd switches every ~5 ticks so external changes stay reflected
        this._serviceTickCounter = (this._serviceTickCounter + 1) % 6;
        if (this._serviceTickCounter === 0)
            this._refreshServiceAndAutostartSwitches();

        const live = discoverKeyboards();
        const oldKeys = this._devices.map(d => d.ledName).join(',');
        const newKeys = live.map(d => d.ledName).join(',');
        this._devices = live;

        if (oldKeys !== newKeys)
            this._rebuildDevicesMenu();

        const targets = this._getSelectedDevices();

        if (enforceGuard && this._settings.get_boolean('keep-on')) {
            const toRestore = targets.filter(d => !d.isOn && !this._disabledIds.has(d.key));
            if (toRestore.length > 0) {
                this._inFlightOps += toRestore.length;
                for (const dev of toRestore) {
                    this._controller.setBrightness(dev, true, () => {
                        this._inFlightOps = Math.max(0, this._inFlightOps - 1);
                        if (this._inFlightOps === 0)
                            this.syncDevices(false);
                    });
                }
            }
        }

        this._updatingUi = true;
        for (const dev of this._devices) {
            const item = this._deviceItems.get(dev.ledName);
            if (item)
                item.setToggleState(dev.isOn);
        }

        const litCount = targets.filter(d => d.isOn).length;
        const anyOn = litCount > 0;
        this.checked = anyOn;
        this.gicon = anyOn ? this._iconOn : this._iconOff;

        if (this._devices.length === 0)
            this.subtitle = 'No Keyboard';
        else if (anyOn)
            this.subtitle = targets.length > 1 ? `ON (${litCount}/${targets.length})` : 'ON';
        else
            this.subtitle = 'OFF';

        this._updatingUi = false;

        if (this._onChangedCallback)
            this._onChangedCallback(anyOn, this._devices.length);
    }

    _rebuildDevicesMenu() {
        this._devicesSection.removeAll();
        this._deviceItems.clear();

        if (this._devices.length === 0) {
            const empty = new PopupMenu.PopupMenuItem('No USB keyboards detected', {
                reactive: false,
            });
            this._devicesSection.addMenuItem(empty);
            return;
        }

        for (const dev of this._devices) {
            const label = dev.usbId ? `${dev.displayName} (${dev.usbId})` : dev.displayName;
            const item = new PopupMenu.PopupSwitchMenuItem(label, dev.isOn);
            item.connect('toggled', (_widget, state) => {
                if (this._updatingUi)
                    return;

                if (state) {
                    this._disabledIds.delete(dev.key);
                    this._lastConfigRaw = writeSharedConfig({
                        desired_on: true,
                        disabled_usb_ids: [...this._disabledIds].sort(),
                    });
                } else {
                    this._disabledIds.add(dev.key);
                    const targetKeys = this._getSelectedDevices().map(t => t.key);
                    const allDisabled =
                        targetKeys.length > 0 && targetKeys.every(k => this._disabledIds.has(k));
                    if (allDisabled && this._settings.get_boolean('keep-on')) {
                        this._syncingFromConfig = true;
                        this._settings.set_boolean('keep-on', false);
                        this._syncingFromConfig = false;
                        this._updatingUi = true;
                        this._guardItem.setToggleState(false);
                        this._updatingUi = false;
                    }

                    this._lastConfigRaw = writeSharedConfig({
                        disabled_usb_ids: [...this._disabledIds].sort(),
                        ...(allDisabled ? {desired_on: false, keep_on: false} : {}),
                    });
                }

                this._inFlightOps += 1;
                this._controller.setBrightness(dev, state, () => {
                    this._inFlightOps = Math.max(0, this._inFlightOps - 1);
                    if (this._inFlightOps === 0)
                        this.syncDevices(false);
                });
            });
            this._devicesSection.addMenuItem(item);
            this._deviceItems.set(dev.ledName, item);
        }
    }

    destroy() {
        if (this._configMonitor) {
            if (this._configMonitorId) {
                this._configMonitor.disconnect(this._configMonitorId);
                this._configMonitorId = 0;
            }
            this._configMonitor.cancel();
            this._configMonitor = null;
        }
        if (this._settingsSignalIds) {
            for (const id of this._settingsSignalIds)
                this._settings.disconnect(id);
            this._settingsSignalIds = [];
        }
        this._deviceItems.clear();
        super.destroy();
    }
});

const Km180Indicator = GObject.registerClass(
class Km180Indicator extends QuickSettings.SystemIndicator {
    _init(extension, settings) {
        super._init();

        this._settings = settings;
        this._controller = new LogindLedController();
        this._pollId = 0;
        this._resumeTimeoutId = 0;
        this._sleepSubId = 0;
        this._isOn = false;

        this._iconOn = Gio.icon_new_for_string(
            `${extension.path}/icons/km180-light-on-symbolic.svg`
        );
        this._iconOff = Gio.icon_new_for_string(
            `${extension.path}/icons/km180-light-off-symbolic.svg`
        );

        this._indicator = this._addIndicator();
        this._indicator.gicon = this._iconOff;
        this._indicator.reactive = true;
        this._indicatorClickId = this._indicator.connect('button-press-event', (_actor, event) => {
            if (event.get_button() === Clutter.BUTTON_MIDDLE) {
                this._toggle.toggleSelected();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._toggle = new Km180Toggle(
            extension,
            settings,
            this._controller,
            anyOn => this._updateIndicatorIcon(anyOn)
        );
        this.quickSettingsItems.push(this._toggle);

        this._showIndicatorId = this._settings.connect('changed::show-indicator', () => {
            this._updateIndicatorIcon(this._isOn);
        });
        this._intervalChangedId = this._settings.connect('changed::poll-interval-ms', () => {
            this._restartTimer();
        });

        // Re-resolve logind session & restore backlight immediately after suspend/resume
        this._sleepSubId = Gio.DBus.system.signal_subscribe(
            LOGIND_BUS,
            LOGIND_MANAGER_IFACE,
            'PrepareForSleep',
            LOGIND_MANAGER_PATH,
            null,
            Gio.DBusSignalFlags.NONE,
            (_conn, _sender, _path, _iface, _signal, params) => {
                const [goingToSleep] = params.deepUnpack();
                if (!goingToSleep) {
                    this._controller.invalidateSession();
                    if (this._resumeTimeoutId) {
                        GLib.Source.remove(this._resumeTimeoutId);
                        this._resumeTimeoutId = 0;
                    }
                    this._resumeTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 800, () => {
                        this._resumeTimeoutId = 0;
                        this._toggle.syncDevices(true);
                        return GLib.SOURCE_REMOVE;
                    });
                }
            }
        );

        this._toggle.syncDevices(false);
        if (this._settings.get_boolean('turn-on-startup')) {
            const cfg = readSharedConfig();
            if (cfg.desired_on !== false)
                this._toggle.setSelectedState(true);
        }

        this._restartTimer();
    }

    _updateIndicatorIcon(anyOn) {
        this._isOn = anyOn;
        this._indicator.gicon = anyOn ? this._iconOn : this._iconOff;
        const mode = this._settings.get_int('show-indicator');
        if (mode === SHOW_NEVER)
            this._indicator.visible = false;
        else if (mode === SHOW_ONLY_ON)
            this._indicator.visible = anyOn;
        else
            this._indicator.visible = true;
    }

    _restartTimer() {
        if (this._pollId) {
            GLib.Source.remove(this._pollId);
            this._pollId = 0;
        }
        const interval = Math.max(200, this._settings.get_int('poll-interval-ms'));
        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, interval, () => {
            this._toggle.syncDevices(true);
            return GLib.SOURCE_CONTINUE;
        });
    }

    destroy() {
        if (this._pollId) {
            GLib.Source.remove(this._pollId);
            this._pollId = 0;
        }
        if (this._resumeTimeoutId) {
            GLib.Source.remove(this._resumeTimeoutId);
            this._resumeTimeoutId = 0;
        }
        if (this._sleepSubId) {
            Gio.DBus.system.signal_unsubscribe(this._sleepSubId);
            this._sleepSubId = 0;
        }
        if (this._indicatorClickId && this._indicator) {
            this._indicator.disconnect(this._indicatorClickId);
            this._indicatorClickId = 0;
        }
        if (this._showIndicatorId) {
            this._settings.disconnect(this._showIndicatorId);
            this._showIndicatorId = 0;
        }
        if (this._intervalChangedId) {
            this._settings.disconnect(this._intervalChangedId);
            this._intervalChangedId = 0;
        }
        if (this._controller) {
            this._controller.destroy();
            this._controller = null;
        }
        this.quickSettingsItems.forEach(item => item.destroy());
        super.destroy();
    }
});

export default class AniviaKm180LightExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._indicator = new Km180Indicator(this, this._settings);
        Main.panel.statusArea.quickSettings.addExternalIndicator(this._indicator);
    }

    disable() {
        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
        this._settings = null;
    }
}
