import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const LEDS_DIR = '/sys/class/leds';
const DECODER = new TextDecoder('utf-8');
const ENCODER = new TextEncoder();

function writeSharedConfigPatch(patch) {
    try {
        const path = GLib.build_filenamev([
            GLib.get_user_config_dir(),
            'anivia-km180-light',
            'config.json',
        ]);
        GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
        const file = Gio.File.new_for_path(path);
        let current = {};
        try {
            const [ok, bytes] = file.load_contents(null);
            if (ok) {
                const parsed = JSON.parse(DECODER.decode(bytes));
                if (parsed && typeof parsed === 'object')
                    current = parsed;
            }
        } catch {
            // ignore
        }
        const next = {...current, ...patch, updated_at: Math.round(Date.now()) / 1000};
        file.replace_contents(
            ENCODER.encode(`${JSON.stringify(next, null, 2)}\n`),
            null,
            false,
            Gio.FileCreateFlags.REPLACE_DESTINATION,
            null
        );
    } catch {
        // ignore
    }
}

function readTextFile(path) {
    try {
        const file = Gio.File.new_for_path(path);
        const [ok, bytes] = file.load_contents(null);
        if (ok)
            return DECODER.decode(bytes).trim();
    } catch {
        // ignore
    }
    return '';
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
            current = target.startsWith('/')
                ? target
                : GLib.canonicalize_filename(target, GLib.path_get_dirname(current));
        }
        return GLib.canonicalize_filename(current, '/');
    } catch {
        return path;
    }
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
            const resolved = resolveRealPath(`${LEDS_DIR}/${ledName}`);
            const inputName = readTextFile(`${GLib.path_get_dirname(resolved)}/name`);

            let usbId = '';
            let mfg = '';
            let prod = '';
            let p = GLib.path_get_dirname(resolved);
            for (let i = 0; i < 10 && p && p !== '/'; i++) {
                const vid = readTextFile(`${p}/idVendor`).toLowerCase();
                const pid = readTextFile(`${p}/idProduct`).toLowerCase();
                if (vid && pid) {
                    usbId = `${vid}:${pid}`;
                    mfg = readTextFile(`${p}/manufacturer`);
                    prod = readTextFile(`${p}/product`);
                    break;
                }
                p = GLib.path_get_dirname(p);
            }

            const parts = [mfg, prod].map(s => s.trim()).filter(Boolean);
            const displayName =
                parts.length === 2 && parts[0].toLowerCase() === parts[1].toLowerCase()
                    ? parts[0]
                    : parts.length > 0
                        ? parts.join(' ')
                        : inputName || ledName;

            devices.push({
                ledName,
                usbId,
                key: usbId || ledName,
                displayName,
            });
        }
        enumerator.close(null);
    } catch {
        // ignore
    }
    return devices.sort((a, b) => a.ledName.localeCompare(b.ledName));
}

export default class AniviaKm180LightPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(520, 560);

        const page = new Adw.PreferencesPage({
            title: 'General',
            icon_name: 'input-keyboard-symbolic',
        });
        window.add(page);

        // Guard & Startup Group
        const guardGroup = new Adw.PreferencesGroup({
            title: 'Backlight &amp; Wayland Guard',
            description: 'Automatically keep the Anivia KM180 Scroll Lock backlight turned on under Wayland.',
        });

        const keepOnRow = new Adw.SwitchRow({
            title: 'Wayland Guard (Keep Light On)',
            subtitle: 'Re-enables the backlight whenever Caps Lock, Num Lock, or USB replug resets Scroll Lock',
        });
        settings.bind('keep-on', keepOnRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        keepOnRow.connect('notify::active', () => {
            writeSharedConfigPatch({
                keep_on: keepOnRow.active,
                ...(keepOnRow.active ? {desired_on: true} : {}),
            });
        });
        guardGroup.add(keepOnRow);

        const startupRow = new Adw.SwitchRow({
            title: 'Turn On at GNOME Startup',
            subtitle: 'Turn the keyboard backlight on automatically when you log in',
        });
        settings.bind('turn-on-startup', startupRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        guardGroup.add(startupRow);

        const intervalRow = new Adw.SpinRow({
            title: 'Guard Check Interval (ms)',
            subtitle: 'How often to check if the backlight was reset',
            adjustment: new Gtk.Adjustment({
                lower: 200,
                upper: 5000,
                step_increment: 100,
                page_increment: 500,
                value: settings.get_int('poll-interval-ms'),
            }),
        });
        settings.bind('poll-interval-ms', intervalRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        guardGroup.add(intervalRow);

        page.add(guardGroup);

        // Panel Appearance Group
        const panelGroup = new Adw.PreferencesGroup({
            title: 'Top Bar Indicator',
        });

        const visibilityModel = Gtk.StringList.new([
            'Always Show',
            'Show Only When Light is ON',
            'Hide Top Bar Icon',
        ]);
        const indicatorRow = new Adw.ComboRow({
            title: 'Indicator Visibility',
            subtitle: 'Control when the keyboard backlight icon appears in the top panel',
            model: visibilityModel,
            selected: settings.get_int('show-indicator'),
        });
        indicatorRow.connect('notify::selected', () => {
            settings.set_int('show-indicator', indicatorRow.selected);
        });
        panelGroup.add(indicatorRow);
        page.add(panelGroup);

        // Keyboards Selection Group
        const devicesGroup = new Adw.PreferencesGroup({
            title: 'Controlled USB Keyboards',
            description: 'Enable specific keyboards to control. Leave all enabled (or all disabled) to control every detected keyboard.',
        });

        const devices = discoverKeyboards();
        const saved = new Set(settings.get_strv('selected-usb-ids').map(s => s.toLowerCase()));

        if (devices.length === 0) {
            devicesGroup.add(new Adw.ActionRow({
                title: 'No USB keyboards detected',
                subtitle: 'Plug in your Anivia KM180 keyboard and reopen preferences.',
            }));
        } else {
            for (const dev of devices) {
                const row = new Adw.SwitchRow({
                    title: dev.displayName,
                    subtitle: `USB ${dev.usbId || 'local'}  •  ${dev.ledName}`,
                    active: saved.size === 0 || saved.has(dev.key.toLowerCase()),
                });
                row.connect('notify::active', () => {
                    const current = new Set(
                        settings.get_strv('selected-usb-ids').map(s => s.toLowerCase())
                    );
                    if (current.size === 0) {
                        for (const d of devices)
                            current.add(d.key.toLowerCase());
                    }
                    if (row.active)
                        current.add(dev.key.toLowerCase());
                    else
                        current.delete(dev.key.toLowerCase());

                    if (current.size === devices.length || current.size === 0) {
                        settings.set_strv('selected-usb-ids', []);
                        writeSharedConfigPatch({selected_usb_ids: []});
                    } else {
                        const list = [...current].sort();
                        settings.set_strv('selected-usb-ids', list);
                        writeSharedConfigPatch({selected_usb_ids: list});
                    }
                });
                devicesGroup.add(row);
            }
        }
        page.add(devicesGroup);
    }
}
