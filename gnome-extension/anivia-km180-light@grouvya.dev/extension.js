import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';

const LEDS_DIR = '/sys/class/leds';
const LOGIND_BUS = 'org.freedesktop.login1';
const LOGIND_MANAGER_PATH = '/org/freedesktop/login1';
const LOGIND_MANAGER_IFACE = 'org.freedesktop.login1.Manager';
const LOGIND_SESSION_IFACE = 'org.freedesktop.login1.Session';

const SHOW_ALWAYS = 0;
const SHOW_ONLY_ON = 1;
const SHOW_NEVER = 2;

const DECODER = new TextDecoder('utf-8');

function readTextFile(path) {
    try {
        const file = Gio.File.new_for_path(path);
        const [ok, bytes] = file.load_contents(null);
        if (ok)
            return DECODER.decode(bytes).trim();
    } catch {
        // Ignore unreadable sysfs attributes
    }
    return '';
}

function readIntFile(path, fallback = 0) {
    const val = parseInt(readTextFile(path), 10);
    return Number.isNaN(val) ? fallback : val;
}

function resolveRealPath(path) {
    try {
        let current = path;
        const visited = new Set();
        while (!visited.has(current)) {
            visited.add(current);
            const file = Gio.File.new_for_path(current);
            const info = file.query_info(
                'standard::is-symlink,standard::symlink-target',
                Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
                null
            );
            if (!info.get_is_symlink())
                break;
            const target = info.get_symlink_target();
            if (target.startsWith('/')) {
                current = target;
            } else {
                const parent = GLib.path_get_dirname(current);
                current = GLib.canonicalize_filename(target, parent);
            }
        }
        return GLib.canonicalize_filename(current, '/');
    } catch {
        return path;
    }
}

function findUsbInfo(resolvedLedPath) {
    let dir = GLib.path_get_dirname(resolvedLedPath);
    for (let i = 0; i < 10 && dir && dir !== '/'; i++) {
        const vid = readTextFile(`${dir}/idVendor`).toLowerCase();
        const pid = readTextFile(`${dir}/idProduct`).toLowerCase();
        if (vid && pid) {
            return {
                usbId: `${vid}:${pid}`,
                manufacturer: readTextFile(`${dir}/manufacturer`),
                product: readTextFile(`${dir}/product`),
            };
        }
        dir = GLib.path_get_dirname(dir);
    }
    return {usbId: '', manufacturer: '', product: ''};
}

function discoverKeyboards() {
    const devices = [];
    try {
        const dir = Gio.File.new_for_path(LEDS_DIR);
        const enumerator = dir.enumerate_children(
            'standard::name',
            Gio.FileQueryInfoFlags.NONE,
            null
        );
        let info;
        while ((info = enumerator.next_file(null)) !== null) {
            const ledName = info.get_name();
            if (!ledName.endsWith('::scrolllock'))
                continue;
            const sysfsPath = `${LEDS_DIR}/${ledName}`;
            const resolved = resolveRealPath(sysfsPath);
            const inputName = readTextFile(`${GLib.path_get_dirname(resolved)}/name`);
            const {usbId, manufacturer, product} = findUsbInfo(resolved);
            const brightness = readIntFile(`${sysfsPath}/brightness`, 0);
            const maxBrightness = Math.max(1, readIntFile(`${sysfsPath}/max_brightness`, 1));

            let displayName = '';
            const parts = [manufacturer, product].map(s => s.trim()).filter(Boolean);
            if (parts.length === 2 && parts[0].toLowerCase() === parts[1].toLowerCase())
                displayName = parts[0];
            else if (parts.length > 0)
                displayName = parts.join(' ');
            else
                displayName = inputName || ledName;

            devices.push({
                ledName,
                sysfsPath,
                usbId,
                key: usbId || ledName,
                displayName,
                brightness,
                maxBrightness,
                isOn: brightness > 0,
            });
        }
        enumerator.close(null);
    } catch {
        // /sys/class/leds unavailable
    }

    devices.sort((a, b) => a.ledName.localeCompare(b.ledName));
    return devices;
}

class LogindLedController {
    constructor() {
        this._sessionPath = null;
        this._resolvingSession = false;
        this._resolveSessionPath();
    }

    _resolveSessionPath() {
        if (this._resolvingSession)
            return;
        this._resolvingSession = true;

        const currentUser = GLib.get_user_name();
        Gio.DBus.system.call(
            LOGIND_BUS,
            LOGIND_MANAGER_PATH,
            LOGIND_MANAGER_IFACE,
            'ListSessions',
            null,
            GLib.VariantType.new('(a(susso))'),
            Gio.DBusCallFlags.NONE,
            3000,
            null,
            (conn, res) => {
                this._resolvingSession = false;
                try {
                    const reply = conn.call_finish(res);
                    const [sessions] = reply.deepUnpack();
                    const seated = sessions.filter(
                        ([_sid, _uid, user, seat]) => user === currentUser && seat && seat.length > 0
                    );
                    if (seated.length > 0) {
                        this._sessionPath = seated[0][4];
                        return;
                    }
                } catch {
                    // Fallback to auto
                }
                this._sessionPath = '/org/freedesktop/login1/session/auto';
            }
        );
    }

    setBrightness(device, on, onDone = null) {
        const target = on ? device.maxBrightness : 0;
        const spath = this._sessionPath || '/org/freedesktop/login1/session/auto';

        const tryCall = (sessionPath, allowFallback) => {
            Gio.DBus.system.call(
                LOGIND_BUS,
                sessionPath,
                LOGIND_SESSION_IFACE,
                'SetBrightness',
                new GLib.Variant('(ssu)', ['leds', device.ledName, target]),
                null,
                Gio.DBusCallFlags.NONE,
                3000,
                null,
                (conn, res) => {
                    try {
                        conn.call_finish(res);
                        this._sessionPath = sessionPath;
                        if (onDone)
                            onDone(true);
                    } catch {
                        if (allowFallback && sessionPath !== '/org/freedesktop/login1/session/auto') {
                            tryCall('/org/freedesktop/login1/session/auto', false);
                        } else {
                            this._resolveSessionPath();
                            if (onDone)
                                onDone(false);
                        }
                    }
                }
            );
        };

        tryCall(spath, true);
    }
}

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

        this._iconOn = Gio.icon_new_for_string(
            `${extension.path}/icons/km180-light-on-symbolic.svg`
        );
        this._iconOff = Gio.icon_new_for_string(
            `${extension.path}/icons/km180-light-off-symbolic.svg`
        );
        this.gicon = this._iconOff;

        this.menu.setHeader(this._iconOn, 'Anivia KM180 Light', 'Keyboard Backlight Controller');

        // Wayland Guard toggle inside submenu
        this._guardItem = new PopupMenu.PopupSwitchMenuItem(
            'Wayland Guard (Keep Light On)',
            this._settings.get_boolean('keep-on')
        );
        this._guardItem.connect('toggled', (_item, state) => {
            if (this._updatingUi)
                return;
            this._settings.set_boolean('keep-on', state);
            if (state)
                this.setSelectedState(true);
        });
        this.menu.addMenuItem(this._guardItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem('Connected Keyboards'));

        this._devicesSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._devicesSection);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const openAppItem = new PopupMenu.PopupMenuItem('Open Anivia KM180 Light App');
        openAppItem.connect('activate', () => this._launchDesktopApp());
        this.menu.addMenuItem(openAppItem);

        const prefsItem = new PopupMenu.PopupMenuItem('Extension Settings');
        prefsItem.connect('activate', () => this._extension.openPreferences());
        this.menu.addMenuItem(prefsItem);

        this.connect('clicked', () => this.toggleSelected());

        this._settingsChangedId = this._settings.connect('changed::keep-on', () => {
            this._updatingUi = true;
            this._guardItem.setToggleState(this._settings.get_boolean('keep-on'));
            this._updatingUi = false;
        });

        this._selectionChangedId = this._settings.connect('changed::selected-usb-ids', () => {
            this.syncDevices(true);
        });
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
        try {
            Gio.Subprocess.new(['anivia-km180-light', 'gui'], Gio.SubprocessFlags.NONE);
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
        if (!wantOn && this._settings.get_boolean('keep-on'))
            this._settings.set_boolean('keep-on', false);

        const targets = this._getSelectedDevices();
        if (targets.length === 0)
            return;

        let remaining = targets.length;
        for (const dev of targets) {
            this._controller.setBrightness(dev, wantOn, () => {
                remaining -= 1;
                if (remaining <= 0)
                    this.syncDevices(false);
            });
        }
    }

    syncDevices(enforceGuard = false) {
        const live = discoverKeyboards();
        const oldKeys = this._devices.map(d => d.ledName).join(',');
        const newKeys = live.map(d => d.ledName).join(',');
        this._devices = live;

        if (oldKeys !== newKeys)
            this._rebuildDevicesMenu();

        const targets = this._getSelectedDevices();

        if (enforceGuard && this._settings.get_boolean('keep-on')) {
            for (const dev of targets) {
                if (!dev.isOn) {
                    this._controller.setBrightness(dev, true, () => {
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
                if (!state && this._settings.get_boolean('keep-on')) {
                    const targets = this._getSelectedDevices();
                    if (targets.some(t => t.ledName === dev.ledName))
                        this._settings.set_boolean('keep-on', false);
                }
                this._controller.setBrightness(dev, state, () => {
                    this.syncDevices(false);
                });
            });
            this._devicesSection.addMenuItem(item);
            this._deviceItems.set(dev.ledName, item);
        }
    }

    destroy() {
        if (this._settingsChangedId) {
            this._settings.disconnect(this._settingsChangedId);
            this._settingsChangedId = 0;
        }
        if (this._selectionChangedId) {
            this._settings.disconnect(this._selectionChangedId);
            this._selectionChangedId = 0;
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
        this._isOn = false;

        this._iconOn = Gio.icon_new_for_string(
            `${extension.path}/icons/km180-light-on-symbolic.svg`
        );
        this._iconOff = Gio.icon_new_for_string(
            `${extension.path}/icons/km180-light-off-symbolic.svg`
        );

        this._indicator = this._addIndicator();
        this._indicator.gicon = this._iconOff;

        this._toggle = new Km180Toggle(
            extension,
            settings,
            this._controller,
            (anyOn) => this._updateIndicatorIcon(anyOn)
        );
        this.quickSettingsItems.push(this._toggle);

        this._showIndicatorId = this._settings.connect('changed::show-indicator', () => {
            this._updateIndicatorIcon(this._isOn);
        });
        this._intervalChangedId = this._settings.connect('changed::poll-interval-ms', () => {
            this._restartTimer();
        });

        this._toggle.syncDevices(false);
        if (this._settings.get_boolean('turn-on-startup'))
            this._toggle.setSelectedState(true);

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
        if (this._showIndicatorId) {
            this._settings.disconnect(this._showIndicatorId);
            this._showIndicatorId = 0;
        }
        if (this._intervalChangedId) {
            this._settings.disconnect(this._intervalChangedId);
            this._intervalChangedId = 0;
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
