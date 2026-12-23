import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export const LEDS_DIR = '/sys/class/leds';
export const LOGIND_BUS = 'org.freedesktop.login1';
export const LOGIND_MANAGER_PATH = '/org/freedesktop/login1';
export const LOGIND_MANAGER_IFACE = 'org.freedesktop.login1.Manager';
export const LOGIND_SESSION_IFACE = 'org.freedesktop.login1.Session';
export const SERVICE_NAME = 'anivia-km180-light.service';

const DECODER = new TextDecoder('utf-8');
const ENCODER = new TextEncoder();

export function getConfigDir() {
    return GLib.build_filenamev([GLib.get_user_config_dir(), 'anivia-km180-light']);
}

export function getSharedConfigPath() {
    return GLib.build_filenamev([getConfigDir(), 'config.json']);
}

export function getAutostartPath() {
    return GLib.build_filenamev([
        GLib.get_user_config_dir(),
        'autostart',
        'anivia-km180-light.desktop',
    ]);
}

export function getServiceFilePath() {
    return GLib.build_filenamev([
        GLib.get_user_config_dir(),
        'systemd',
        'user',
        SERVICE_NAME,
    ]);
}

export function getSharedConfigMtime() {
    try {
        const file = Gio.File.new_for_path(getSharedConfigPath());
        const info = file.query_info(
            'time::modified,time::modified-usec',
            Gio.FileQueryInfoFlags.NONE,
            null
        );
        return (
            info.get_attribute_uint64('time::modified') * 1e6 +
            info.get_attribute_uint32('time::modified-usec')
        );
    } catch {
        return 0;
    }
}

export function getSharedConfigRaw() {
    try {
        const file = Gio.File.new_for_path(getSharedConfigPath());
        const [ok, bytes] = file.load_contents(null);
        if (ok)
            return DECODER.decode(bytes);
    } catch {
        // Missing or unreadable
    }
    return '';
}

export function readSharedConfig() {
    try {
        const raw = getSharedConfigRaw();
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object')
                return parsed;
        }
    } catch {
        // Missing or unreadable config
    }
    return {};
}

export function writeSharedConfig(patch) {
    try {
        const path = getSharedConfigPath();
        GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);

        const current = readSharedConfig();
        const next = {
            ...current,
            ...patch,
            updated_at: Math.round(Date.now()) / 1000,
        };
        const raw = `${JSON.stringify(next, null, 2)}\n`;
        const data = ENCODER.encode(raw);
        const file = Gio.File.new_for_path(path);
        file.replace_contents(
            data,
            null,
            false,
            Gio.FileCreateFlags.REPLACE_DESTINATION,
            null
        );
        return raw;
    } catch {
        return '';
    }
}

export function normalizeSelectedIds(selectedSet, liveKeys) {
    if (liveKeys.length === 0)
        return [...selectedSet].sort();
    const allLiveIncluded = liveKeys.every(k => selectedSet.has(k));
    if (allLiveIncluded || selectedSet.size === 0)
        return [];
    return liveKeys.filter(k => selectedSet.has(k)).sort();
}

export function readTextFile(path) {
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

export function readIntFile(path, fallback = 0) {
    const val = parseInt(readTextFile(path), 10);
    return Number.isNaN(val) ? fallback : val;
}

export function resolveRealPath(path) {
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

export function discoverKeyboards() {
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

            const parts = [manufacturer, product].map(s => s.trim()).filter(Boolean);
            let displayName = '';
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
                key: (usbId || ledName).toLowerCase(),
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

export function resolveAppExecutable() {
    const inPath = GLib.find_program_in_path('anivia-km180-light');
    if (inPath)
        return inPath;

    const candidates = [
        GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'anivia-km180-light']),
        '/usr/bin/anivia-km180-light',
        '/snap/bin/anivia-km180-light',
    ];
    for (const candidate of candidates) {
        if (GLib.file_test(candidate, GLib.FileTest.IS_EXECUTABLE))
            return candidate;
    }
    return null;
}

export function isAutostartEnabled() {
    return GLib.file_test(getAutostartPath(), GLib.FileTest.IS_REGULAR);
}

export function setAutostart(enabled) {
    const path = getAutostartPath();
    const file = Gio.File.new_for_path(path);
    if (!enabled) {
        try {
            if (file.query_exists(null))
                file.delete(null);
            return true;
        } catch {
            return false;
        }
    }

    const exe = resolveAppExecutable() || 'anivia-km180-light';
    const content = [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Anivia KM180 Light',
        'Comment=Turn on Anivia KM180 keyboard backlight at login',
        `Exec=${exe} on`,
        'Icon=anivia-km180-light',
        'Terminal=false',
        'Categories=Settings;HardwareSettings;',
        'X-GNOME-Autostart-enabled=true',
        '',
    ].join('\n');

    try {
        GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
        file.replace_contents(
            ENCODER.encode(content),
            null,
            false,
            Gio.FileCreateFlags.REPLACE_DESTINATION,
            null
        );
        return true;
    } catch {
        return false;
    }
}

export function runCommandAsync(argv, callback) {
    try {
        const proc = Gio.Subprocess.new(
            argv,
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
        );
        proc.communicate_utf8_async(null, null, (p, res) => {
            try {
                const [, stdout, stderr] = p.communicate_utf8_finish(res);
                const ok = p.get_successful();
                if (callback)
                    callback(ok, (stdout || '').trim(), (stderr || '').trim());
            } catch (e) {
                if (callback)
                    callback(false, '', String(e));
            }
        });
    } catch (e) {
        if (callback)
            callback(false, '', String(e));
    }
}

export function checkSystemdServiceAsync(callback) {
    if (!GLib.find_program_in_path('systemctl')) {
        callback(false, false);
        return;
    }
    runCommandAsync(['systemctl', '--user', 'is-active', SERVICE_NAME], (ok) => {
        callback(true, ok);
    });
}

export function setSystemdServiceAsync(enabled, callback) {
    if (!GLib.find_program_in_path('systemctl')) {
        if (callback)
            callback(false, 'systemctl is not available');
        return;
    }

    if (!enabled) {
        runCommandAsync(['systemctl', '--user', 'disable', '--now', SERVICE_NAME], (ok, _out, err) => {
            if (callback)
                callback(ok, ok ? 'Background service stopped' : (err || 'Failed to stop service'));
        });
        return;
    }

    const exe = resolveAppExecutable();
    if (!exe) {
        if (callback)
            callback(false, 'anivia-km180-light command not found in PATH');
        return;
    }

    const unitPath = getServiceFilePath();
    const unit = [
        '[Unit]',
        'Description=Anivia KM180 Keyboard Backlight Guard',
        'After=graphical-session.target',
        '',
        '[Service]',
        'Type=simple',
        `ExecStart=${exe} watch`,
        'Restart=on-failure',
        'RestartSec=2',
        '',
        '[Install]',
        'WantedBy=default.target',
        '',
    ].join('\n');

    try {
        GLib.mkdir_with_parents(GLib.path_get_dirname(unitPath), 0o755);
        Gio.File.new_for_path(unitPath).replace_contents(
            ENCODER.encode(unit),
            null,
            false,
            Gio.FileCreateFlags.REPLACE_DESTINATION,
            null
        );
    } catch (e) {
        if (callback)
            callback(false, String(e));
        return;
    }

    runCommandAsync(['systemctl', '--user', 'daemon-reload'], () => {
        runCommandAsync(['systemctl', '--user', 'enable', '--now', SERVICE_NAME], (ok, _out, err) => {
            if (callback)
                callback(ok, ok ? 'Background service running' : (err || 'Failed to enable service'));
        });
    });
}

export class LogindLedController {
    constructor() {
        this._sessionPath = null;
        this._resolvingSession = false;
        this._destroyed = false;
        this._resolveSessionPath();
    }

    _getSessionProp(objPath, propName, callback) {
        Gio.DBus.system.call(
            LOGIND_BUS,
            objPath,
            'org.freedesktop.DBus.Properties',
            'Get',
            new GLib.Variant('(ss)', [LOGIND_SESSION_IFACE, propName]),
            GLib.VariantType.new('(v)'),
            Gio.DBusCallFlags.NONE,
            2000,
            null,
            (conn, res) => {
                if (this._destroyed)
                    return;
                try {
                    const reply = conn.call_finish(res);
                    callback(reply.deepUnpack()[0].deepUnpack());
                } catch {
                    callback(null);
                }
            }
        );
    }

    _resolveSessionPath() {
        if (this._resolvingSession || this._destroyed)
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
            2500,
            null,
            (conn, res) => {
                if (this._destroyed)
                    return;
                try {
                    const reply = conn.call_finish(res);
                    const [sessions] = reply.deepUnpack();
                    const seated = sessions.filter(
                        ([_sid, _uid, user, seat]) => user === currentUser && seat && seat.length > 0
                    );
                    if (seated.length === 0) {
                        this._sessionPath = '/org/freedesktop/login1/session/auto';
                        this._resolvingSession = false;
                        return;
                    }
                    if (seated.length === 1) {
                        this._sessionPath = seated[0][4];
                        this._resolvingSession = false;
                        return;
                    }

                    let remaining = seated.length;
                    let bestPath = seated[seated.length - 1][4];
                    let bestScore = -1;

                    for (const entry of seated) {
                        const objPath = entry[4];
                        this._getSessionProp(objPath, 'Active', active => {
                            this._getSessionProp(objPath, 'Type', stype => {
                                if (this._destroyed)
                                    return;
                                let score = 0;
                                if (active === true)
                                    score += 10;
                                if (stype === 'wayland' || stype === 'x11')
                                    score += 3;
                                if (score > bestScore) {
                                    bestScore = score;
                                    bestPath = objPath;
                                }
                                remaining -= 1;
                                if (remaining <= 0) {
                                    this._sessionPath = bestPath;
                                    this._resolvingSession = false;
                                }
                            });
                        });
                    }
                } catch {
                    this._sessionPath = '/org/freedesktop/login1/session/auto';
                    this._resolvingSession = false;
                }
            }
        );
    }

    invalidateSession() {
        this._sessionPath = null;
        this._resolveSessionPath();
    }

    setBrightness(device, on, onDone = null) {
        if (this._destroyed)
            return;

        const target = on ? device.maxBrightness : 0;
        const primary = this._sessionPath || '/org/freedesktop/login1/session/auto';

        const tryCall = (sessionPath, allowFallback) => {
            Gio.DBus.system.call(
                LOGIND_BUS,
                sessionPath,
                LOGIND_SESSION_IFACE,
                'SetBrightness',
                new GLib.Variant('(ssu)', ['leds', device.ledName, target]),
                null,
                Gio.DBusCallFlags.NONE,
                2500,
                null,
                (conn, res) => {
                    if (this._destroyed)
                        return;
                    try {
                        conn.call_finish(res);
                        this._sessionPath = sessionPath;
                        if (onDone)
                            onDone(true);
                    } catch {
                        if (allowFallback && sessionPath !== '/org/freedesktop/login1/session/auto') {
                            this._sessionPath = null;
                            tryCall('/org/freedesktop/login1/session/auto', false);
                        } else {
                            this.invalidateSession();
                            if (onDone)
                                onDone(false);
                        }
                    }
                }
            );
        };

        tryCall(primary, true);
    }

    destroy() {
        this._destroyed = true;
    }
}
