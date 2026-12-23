import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {
    LogindLedController,
    checkSystemdServiceAsync,
    discoverKeyboards,
    getConfigDir,
    getSharedConfigRaw,
    isAutostartEnabled,
    normalizeSelectedIds,
    readIntFile,
    setAutostart,
    setSystemdServiceAsync,
    writeSharedConfig,
} from './shared.js';

export default class AniviaKm180LightPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const controller = new LogindLedController();
        window.set_default_size(540, 740);

        let updatingUi = false;
        let lastConfigRaw = '';
        let deviceRows = [];
        let disabledIds = new Set();
        let serviceTick = 0;
        let configMonitor = null;
        let configMonitorId = 0;

        const toast = message => {
            const t = Adw.Toast.new(message);
            t.set_timeout(2);
            window.add_toast(t);
        };

        const refreshServiceAndAutostart = () => {
            updatingUi = true;
            const autoOn = isAutostartEnabled();
            if (autostartRow.active !== autoOn)
                autostartRow.set_active(autoOn);
            updatingUi = false;

            checkSystemdServiceAsync((available, active) => {
                bgGuardRow.set_visible(available);
                if (available && bgGuardRow.active !== active) {
                    updatingUi = true;
                    bgGuardRow.set_active(active);
                    updatingUi = false;
                }
            });
        };

        // Sync settings from shared config.json whenever it changes externally
        const pullSharedConfig = (force = false) => {
            const raw = getSharedConfigRaw();
            if (!raw || (!force && raw === lastConfigRaw))
                return;
            lastConfigRaw = raw;

            let cfg;
            try {
                cfg = JSON.parse(raw);
                if (!cfg || typeof cfg !== 'object')
                    return;
            } catch {
                return;
            }

            updatingUi = true;
            if (typeof cfg.keep_on === 'boolean') {
                if (settings.get_boolean('keep-on') !== cfg.keep_on)
                    settings.set_boolean('keep-on', cfg.keep_on);
                if (keepOnRow.active !== cfg.keep_on)
                    keepOnRow.set_active(cfg.keep_on);
            }
            if (typeof cfg.turn_on_startup === 'boolean') {
                if (settings.get_boolean('turn-on-startup') !== cfg.turn_on_startup)
                    settings.set_boolean('turn-on-startup', cfg.turn_on_startup);
            }
            if (typeof cfg.autostart_enabled === 'boolean' && autostartRow.active !== cfg.autostart_enabled)
                autostartRow.set_active(cfg.autostart_enabled);
            if (typeof cfg.bg_guard_enabled === 'boolean' && bgGuardRow.visible && bgGuardRow.active !== cfg.bg_guard_enabled)
                bgGuardRow.set_active(cfg.bg_guard_enabled);
            if (typeof cfg.poll_interval_ms === 'number') {
                const clamped = Math.min(5000, Math.max(200, Math.round(cfg.poll_interval_ms)));
                if (settings.get_int('poll-interval-ms') !== clamped)
                    settings.set_int('poll-interval-ms', clamped);
                if (Math.round(intervalRow.value) !== clamped)
                    intervalRow.set_value(clamped);
            }
            if (typeof cfg.show_indicator === 'number') {
                const clamped = Math.min(2, Math.max(0, Math.round(cfg.show_indicator)));
                if (settings.get_int('show-indicator') !== clamped)
                    settings.set_int('show-indicator', clamped);
                if (indicatorRow.selected !== clamped)
                    indicatorRow.set_selected(clamped);
            }
            if (Array.isArray(cfg.disabled_usb_ids)) {
                disabledIds = new Set(
                    cfg.disabled_usb_ids.filter(x => typeof x === 'string').map(x => x.toLowerCase())
                );
            }
            if (Array.isArray(cfg.selected_usb_ids)) {
                const incoming = cfg.selected_usb_ids
                    .filter(x => typeof x === 'string')
                    .map(x => x.toLowerCase())
                    .sort();
                const existing = settings.get_strv('selected-usb-ids')
                    .map(x => x.toLowerCase())
                    .sort();
                if (incoming.join(',') !== existing.join(','))
                    settings.set_strv('selected-usb-ids', incoming);
            }
            updatingUi = false;
            refreshServiceAndAutostart();
        };

        const page = new Adw.PreferencesPage({
            title: 'Anivia KM180 Light',
            icon_name: 'input-keyboard-symbolic',
        });
        window.add(page);

        // 1. Master Controls Group (full parity with GTK4 app hero buttons)
        const controlGroup = new Adw.PreferencesGroup({
            title: 'Quick Backlight Control',
            description: 'Turn your Anivia KM180 backlight on or off immediately—synchronized with the desktop app and Quick Settings.',
        });

        const statusRow = new Adw.ActionRow({
            title: 'Backlight Status',
            subtitle: 'Checking connected keyboards...',
        });

        const btnBox = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 8,
            valign: Gtk.Align.CENTER,
        });

        const btnOn = new Gtk.Button({label: 'Turn On'});
        btnOn.add_css_class('suggested-action');
        btnOn.add_css_class('pill');

        const btnOff = new Gtk.Button({label: 'Turn Off'});
        btnOff.add_css_class('pill');

        btnBox.append(btnOn);
        btnBox.append(btnOff);
        statusRow.add_suffix(btnBox);
        controlGroup.add(statusRow);
        page.add(controlGroup);

        // 2. Automation & Wayland Guard Group (full parity with GTK4 app)
        const guardGroup = new Adw.PreferencesGroup({
            title: 'Automation &amp; Wayland Guard',
            description: 'Wayland resets Scroll Lock when Caps Lock or Num Lock is pressed. Keep the guard on to restore the backlight automatically.',
        });

        const bgGuardRow = new Adw.SwitchRow({
            title: 'Keep Light On in Background (systemd)',
            subtitle: 'Runs the single-instance anivia-km180-light systemd user service',
        });
        guardGroup.add(bgGuardRow);

        const keepOnRow = new Adw.SwitchRow({
            title: 'Wayland Guard (Keep Light On)',
            subtitle: 'Auto-restores the backlight immediately when Caps Lock, Num Lock, or USB replug resets it',
            active: settings.get_boolean('keep-on'),
        });
        guardGroup.add(keepOnRow);

        const autostartRow = new Adw.SwitchRow({
            title: 'Turn On Automatically at Login',
            subtitle: 'Creates ~/.config/autostart/anivia-km180-light.desktop and enables startup light-on',
            active: isAutostartEnabled(),
        });
        guardGroup.add(autostartRow);

        const intervalRow = new Adw.SpinRow({
            title: 'Guard Check Interval (ms)',
            subtitle: 'How often to check if the backlight was reset (synced with app)',
            adjustment: new Gtk.Adjustment({
                lower: 200,
                upper: 5000,
                step_increment: 100,
                page_increment: 500,
                value: settings.get_int('poll-interval-ms'),
            }),
        });
        guardGroup.add(intervalRow);
        page.add(guardGroup);

        // 3. Top Bar Indicator Group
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
            subtitle: 'Middle-click the top bar icon to toggle the keyboard light directly',
            model: visibilityModel,
            selected: settings.get_int('show-indicator'),
        });
        panelGroup.add(indicatorRow);
        page.add(panelGroup);

        // 4. Connected USB Keyboards Group (checkbox selection + live individual ON/OFF switches)
        const refreshBtn = new Gtk.Button({
            icon_name: 'view-refresh-symbolic',
            tooltip_text: 'Refresh Connected USB Keyboards',
            valign: Gtk.Align.CENTER,
        });
        refreshBtn.add_css_class('flat');

        const devicesGroup = new Adw.PreferencesGroup({
            title: 'Connected USB Keyboards',
            description: 'Check keyboards to include in master controls &amp; guard. Toggle individual switches to test which USB device is your Anivia KM180.',
            header_suffix: refreshBtn,
        });
        const devicesListBox = new Gtk.ListBox({
            selection_mode: Gtk.SelectionMode.NONE,
        });
        devicesListBox.add_css_class('boxed-list');
        devicesGroup.add(devicesListBox);
        page.add(devicesGroup);

        const getSelectedDevices = () => {
            const current = deviceRows.map(r => r.dev);
            const sel = new Set(settings.get_strv('selected-usb-ids').map(s => s.toLowerCase()));
            if (sel.size === 0)
                return current;
            const matched = current.filter(d => sel.has(d.key));
            return matched.length > 0 ? matched : current;
        };

        const updateStatusHeader = () => {
            const all = deviceRows.map(r => r.dev);
            const sel = getSelectedDevices();
            const lit = sel.filter(d => d.isOn).length;
            if (all.length === 0) {
                statusRow.set_title('No Keyboard Detected');
                statusRow.set_subtitle('Connect your Anivia KM180 via USB and click Refresh');
            } else if (lit > 0) {
                statusRow.set_title('Backlight is ON');
                statusRow.set_subtitle(`${lit} of ${sel.length} selected keyboard${sel.length === 1 ? '' : 's'} lit`);
            } else {
                statusRow.set_title('Backlight is OFF');
                statusRow.set_subtitle('Click Turn On or toggle a keyboard below');
            }
        };

        const syncDeviceStates = () => {
            updatingUi = true;
            for (const entry of deviceRows) {
                const b = readIntFile(`${entry.dev.sysfsPath}/brightness`, 0);
                entry.dev.brightness = b;
                entry.dev.isOn = b > 0;
                if (entry.sw.get_active() !== entry.dev.isOn)
                    entry.sw.set_active(entry.dev.isOn);
                entry.badge.set_label(entry.dev.isOn ? 'ON' : 'OFF');
                entry.badge.set_opacity(entry.dev.isOn ? 1.0 : 0.55);

                const sel = new Set(settings.get_strv('selected-usb-ids').map(s => s.toLowerCase()));
                const checked = sel.size === 0 || sel.has(entry.dev.key);
                if (entry.check.get_active() !== checked)
                    entry.check.set_active(checked);
            }
            updateStatusHeader();
            updatingUi = false;
        };

        const rebuildDevicesList = (showToast = false) => {
            updatingUi = true;
            while (devicesListBox.get_first_child())
                devicesListBox.remove(devicesListBox.get_first_child());
            deviceRows = [];

            const devices = discoverKeyboards();
            const savedSel = new Set(settings.get_strv('selected-usb-ids').map(s => s.toLowerCase()));

            if (devices.length === 0) {
                devicesListBox.append(new Adw.ActionRow({
                    title: 'No USB keyboards detected',
                    subtitle: 'Plug in your Anivia KM180 keyboard and click Refresh.',
                }));
                updateStatusHeader();
                updatingUi = false;
                if (showToast)
                    toast('No keyboard Scroll Lock LEDs detected');
                return;
            }

            for (const dev of devices) {
                const row = new Adw.ActionRow({
                    title: dev.displayName,
                    subtitle: `USB ${dev.usbId || 'local'}  •  ${dev.ledName}`,
                });

                const check = new Gtk.CheckButton({
                    active: savedSel.size === 0 || savedSel.has(dev.key),
                    valign: Gtk.Align.CENTER,
                    tooltip_text: 'Include in master toggle and Wayland guard',
                });
                check.connect('toggled', () => {
                    if (updatingUi)
                        return;
                    const allKeys = deviceRows.map(r => r.dev.key);
                    const current = new Set(settings.get_strv('selected-usb-ids').map(s => s.toLowerCase()));
                    if (current.size === 0) {
                        for (const k of allKeys)
                            current.add(k);
                    }
                    if (check.get_active())
                        current.add(dev.key);
                    else
                        current.delete(dev.key);

                    const next = normalizeSelectedIds(current, allKeys);
                    settings.set_strv('selected-usb-ids', next);
                    lastConfigRaw = writeSharedConfig({selected_usb_ids: next});
                    updateStatusHeader();
                });
                row.add_prefix(check);

                const badge = new Gtk.Label({
                    label: dev.isOn ? 'ON' : 'OFF',
                    valign: Gtk.Align.CENTER,
                });
                badge.add_css_class('caption-heading');
                badge.set_margin_end(6);
                row.add_suffix(badge);

                const sw = new Gtk.Switch({
                    active: dev.isOn,
                    valign: Gtk.Align.CENTER,
                });
                sw.connect('state-set', (_widget, state) => {
                    if (updatingUi)
                        return false;

                    if (state) {
                        disabledIds.delete(dev.key);
                        lastConfigRaw = writeSharedConfig({
                            desired_on: true,
                            disabled_usb_ids: [...disabledIds].sort(),
                        });
                    } else {
                        disabledIds.add(dev.key);
                        const selKeys = getSelectedDevices().map(d => d.key);
                        const allDisabled = selKeys.length > 0 && selKeys.every(k => disabledIds.has(k));
                        if (allDisabled) {
                            updatingUi = true;
                            settings.set_boolean('keep-on', false);
                            keepOnRow.set_active(false);
                            updatingUi = false;
                        }
                        lastConfigRaw = writeSharedConfig({
                            disabled_usb_ids: [...disabledIds].sort(),
                            ...(allDisabled ? {desired_on: false, keep_on: false} : {}),
                        });
                    }

                    controller.setBrightness(dev, state, ok => {
                        if (ok) {
                            syncDeviceStates();
                            toast(`${dev.displayName} turned ${state ? 'ON' : 'OFF'}`);
                        } else {
                            syncDeviceStates();
                            toast(`Failed to change ${dev.displayName}`);
                        }
                    });
                    return false;
                });
                row.add_suffix(sw);

                devicesListBox.append(row);
                deviceRows.push({dev, sw, check, badge});
            }

            updateStatusHeader();
            updatingUi = false;
            if (showToast)
                toast(`Detected ${devices.length} keyboard(s)`);
        };

        const setSelected = wantOn => {
            if (wantOn) {
                disabledIds.clear();
                lastConfigRaw = writeSharedConfig({
                    desired_on: true,
                    disabled_usb_ids: [],
                });
            } else {
                updatingUi = true;
                settings.set_boolean('keep-on', false);
                keepOnRow.set_active(false);
                updatingUi = false;
                lastConfigRaw = writeSharedConfig({
                    desired_on: false,
                    keep_on: false,
                });
            }

            const targets = getSelectedDevices();
            if (targets.length === 0) {
                toast('No keyboard detected');
                return;
            }
            let remaining = targets.length;
            let succeeded = 0;
            for (const dev of targets) {
                controller.setBrightness(dev, wantOn, ok => {
                    if (ok)
                        succeeded += 1;
                    remaining -= 1;
                    if (remaining <= 0) {
                        syncDeviceStates();
                        toast(
                            succeeded > 0
                                ? `Backlight turned ${wantOn ? 'ON' : 'OFF'} (${succeeded} keyboard${succeeded === 1 ? '' : 's'})`
                                : 'Failed to toggle keyboard light'
                        );
                    }
                });
            }
        };

        // Wire signals
        btnOn.connect('clicked', () => setSelected(true));
        btnOff.connect('clicked', () => setSelected(false));
        refreshBtn.connect('clicked', () => rebuildDevicesList(true));

        bgGuardRow.connect('notify::active', () => {
            if (updatingUi)
                return;
            const enabled = bgGuardRow.active;
            setSystemdServiceAsync(enabled, (ok, msg) => {
                if (!ok) {
                    updatingUi = true;
                    bgGuardRow.set_active(!enabled);
                    updatingUi = false;
                    toast(msg);
                    return;
                }
                if (enabled) {
                    updatingUi = true;
                    settings.set_boolean('keep-on', true);
                    keepOnRow.set_active(true);
                    updatingUi = false;
                    lastConfigRaw = writeSharedConfig({
                        bg_guard_enabled: true,
                        keep_on: true,
                        desired_on: true,
                    });
                    setSelected(true);
                } else {
                    lastConfigRaw = writeSharedConfig({bg_guard_enabled: false});
                }
                toast(msg);
            });
        });

        keepOnRow.connect('notify::active', () => {
            if (updatingUi)
                return;
            const active = keepOnRow.active;
            settings.set_boolean('keep-on', active);
            lastConfigRaw = writeSharedConfig({
                keep_on: active,
                ...(active ? {desired_on: true} : {}),
            });
            if (active)
                setSelected(true);
            else
                toast('Wayland guard paused');
        });

        autostartRow.connect('notify::active', () => {
            if (updatingUi)
                return;
            const enabled = autostartRow.active;
            const ok = setAutostart(enabled);
            if (!ok) {
                updatingUi = true;
                autostartRow.set_active(!enabled);
                updatingUi = false;
                toast('Failed to update autostart entry');
                return;
            }
            settings.set_boolean('turn-on-startup', enabled);
            lastConfigRaw = writeSharedConfig({
                autostart_enabled: enabled,
                turn_on_startup: enabled,
            });
            toast(enabled ? 'Autostart enabled for login' : 'Autostart entry removed');
        });

        intervalRow.connect('notify::value', () => {
            if (updatingUi)
                return;
            const val = Math.round(intervalRow.value);
            if (val === settings.get_int('poll-interval-ms'))
                return;
            settings.set_int('poll-interval-ms', val);
            lastConfigRaw = writeSharedConfig({poll_interval_ms: val});
        });

        indicatorRow.connect('notify::selected', () => {
            if (updatingUi)
                return;
            if (indicatorRow.selected === settings.get_int('show-indicator'))
                return;
            settings.set_int('show-indicator', indicatorRow.selected);
            lastConfigRaw = writeSharedConfig({show_indicator: indicatorRow.selected});
        });

        // Instant FileMonitor on ~/.config/anivia-km180-light/config.json
        try {
            const dirPath = getConfigDir();
            GLib.mkdir_with_parents(dirPath, 0o755);
            configMonitor = Gio.File.new_for_path(dirPath).monitor_directory(
                Gio.FileMonitorFlags.NONE,
                null
            );
            configMonitorId = configMonitor.connect('changed', (_mon, file) => {
                if (file && file.get_basename() === 'config.json') {
                    pullSharedConfig(false);
                    syncDeviceStates();
                }
            });
        } catch {
            // Polling fallback still handles sync
        }

        // Initial load
        pullSharedConfig(true);
        rebuildDevicesList(false);
        refreshServiceAndAutostart();

        // Live sync timer while Preferences window is open
        const pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            pullSharedConfig(false);
            serviceTick = (serviceTick + 1) % 4;
            if (serviceTick === 0)
                refreshServiceAndAutostart();

            const liveNames = discoverKeyboards().map(d => d.ledName).join(',');
            const shownNames = deviceRows.map(r => r.dev.ledName).join(',');
            if (liveNames !== shownNames)
                rebuildDevicesList(false);
            else
                syncDeviceStates();
            return GLib.SOURCE_CONTINUE;
        });

        window.connect('close-request', () => {
            GLib.Source.remove(pollId);
            if (configMonitor) {
                if (configMonitorId) {
                    configMonitor.disconnect(configMonitorId);
                    configMonitorId = 0;
                }
                configMonitor.cancel();
                configMonitor = null;
            }
            controller.destroy();
            return false;
        });
    }
}
