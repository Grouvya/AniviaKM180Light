#!/usr/bin/env python3
"""Anivia KM180 Keyboard Backlight Controller — GTK4/Libadwaita GUI & CLI.

Many budget backlit USB keyboards (including the Anivia KM180) wire their
hardware backlight toggle to the Scroll Lock LED. On Linux—especially GNOME
Wayland—pressing Scroll Lock often does not toggle the LED, and pressing
Caps Lock / Num Lock can reset it back to off.

This application controls keyboard Scroll Lock LEDs via systemd-logind's
org.freedesktop.login1.Session.SetBrightness D-Bus API (with busctl, sysfs,
and xset fallbacks), so it works without sudo on both Wayland and X11.
"""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path

APP_ID = "dev.grouvya.AniviaKM180Light"
APP_NAME = "Anivia KM180 Light"
APP_VERSION = "1.3.1"
GNOME_EXT_UUID = "anivia-km180-light@grouvya.dev"
SCRIPT_DIR = Path(__file__).resolve().parent
ICON_PATH = SCRIPT_DIR / "icon.svg"

LEDS_DIR = Path("/sys/class/leds")
IS_SNAP = os.environ.get("SNAP_NAME") == "anivia-km180-light"
REAL_HOME = Path(os.environ.get("SNAP_REAL_HOME") or Path.home())
XDG_CONFIG = Path(os.environ.get("XDG_CONFIG_HOME") or (REAL_HOME / ".config"))
if IS_SNAP:
    # Inside our own Snap confinement, XDG_CONFIG_HOME points into ~/snap/<name>/current/.config,
    # while dot-config-autostart grants access to the real ~/.config/autostart.
    REAL_CONFIG = REAL_HOME / ".config"
else:
    REAL_CONFIG = XDG_CONFIG

CONFIG_DIR = REAL_CONFIG / "anivia-km180-light"
CONFIG_FILE = CONFIG_DIR / "config.json"
AUTOSTART_FILE = REAL_CONFIG / "autostart" / "anivia-km180-light.desktop"
SYSTEMD_USER_DIR = REAL_CONFIG / "systemd" / "user"
SERVICE_NAME = "anivia-km180-light.service"
SERVICE_FILE = SYSTEMD_USER_DIR / SERVICE_NAME

APP_CSS = """
.hero-card {
    border-radius: 20px;
    padding: 24px 20px 20px 20px;
    background: alpha(@card_bg_color, 0.92);
    border: 1.5px solid alpha(@window_fg_color, 0.10);
    transition: border-color 220ms ease, box-shadow 220ms ease, background-color 220ms ease;
}

.hero-card.light-on {
    border: 1.5px solid alpha(@accent_bg_color, 0.65);
    box-shadow: 0 6px 26px alpha(@accent_bg_color, 0.18);
}

.rgb-strip {
    min-height: 5px;
    border-radius: 9999px;
    margin-bottom: 14px;
    background: alpha(@window_fg_color, 0.10);
    transition: opacity 250ms ease;
}

.rgb-strip.light-on {
    background: linear-gradient(90deg, #ff4d6d, #ffb703, #2ec4b6, #3a86ff, #9b5de5);
}

button.power-circle {
    min-width: 82px;
    min-height: 82px;
    border-radius: 9999px;
    padding: 0;
    background: alpha(@window_fg_color, 0.08);
    border: 2px solid alpha(@window_fg_color, 0.14);
    transition: all 200ms ease;
}

button.power-circle:hover {
    background: alpha(@window_fg_color, 0.14);
}

button.power-circle.light-on {
    background: linear-gradient(135deg, #2ec4b6, #3a86ff, #9b5de5);
    color: #ffffff;
    border-color: alpha(#ffffff, 0.35);
    box-shadow: 0 0 24px alpha(#3a86ff, 0.45);
}

button.power-circle.light-on:hover {
    box-shadow: 0 0 32px alpha(#9b5de5, 0.60);
}

.status-badge {
    border-radius: 9999px;
    padding: 3px 10px;
    font-size: 0.78em;
    font-weight: 700;
    letter-spacing: 0.03em;
}

.status-badge-on {
    background: alpha(@success_bg_color, 0.22);
    color: @success_color;
}

.status-badge-off {
    background: alpha(@window_fg_color, 0.08);
    color: alpha(@window_fg_color, 0.58);
}
"""


@dataclass
class KeyboardLED:
    """Represents a discovered keyboard Scroll Lock LED in sysfs."""

    led_name: str
    sysfs_path: Path
    input_name: str
    usb_vid: str
    usb_pid: str
    usb_manufacturer: str
    usb_product: str
    brightness: int
    max_brightness: int

    @property
    def usb_id(self) -> str:
        if self.usb_vid and self.usb_pid:
            return f"{self.usb_vid}:{self.usb_pid}".lower()
        return ""

    @property
    def key(self) -> str:
        return self.usb_id or self.led_name.lower()

    @property
    def display_name(self) -> str:
        parts = [p.strip() for p in (self.usb_manufacturer, self.usb_product) if p and p.strip()]
        if parts:
            if len(parts) == 2 and parts[0].lower() == parts[1].lower():
                return parts[0]
            return " ".join(parts)
        return self.input_name or self.led_name

    @property
    def is_on(self) -> bool:
        return self.brightness > 0


def _read_text(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return ""


def _read_int(path: Path, default: int = 0) -> int:
    try:
        return int(_read_text(path))
    except ValueError:
        return default


def _find_usb_info(resolved_led_path: Path) -> tuple[str, str, str, str]:
    """Walk up sysfs ancestors to find USB idVendor/idProduct/manufacturer/product."""
    for parent in resolved_led_path.parents:
        vid_file = parent / "idVendor"
        pid_file = parent / "idProduct"
        if vid_file.is_file() and pid_file.is_file():
            return (
                _read_text(vid_file).lower(),
                _read_text(pid_file).lower(),
                _read_text(parent / "manufacturer"),
                _read_text(parent / "product"),
            )
    return ("", "", "", "")


def discover_keyboards() -> list[KeyboardLED]:
    """Discover all keyboard Scroll Lock LEDs currently exposed in /sys/class/leds."""
    if not LEDS_DIR.is_dir():
        return []

    devices: list[KeyboardLED] = []
    try:
        entries = sorted(LEDS_DIR.glob("*::scrolllock"))
    except OSError:
        return []

    for entry in entries:
        try:
            resolved = entry.resolve()
        except OSError:
            resolved = entry
        input_name = _read_text(resolved.parent / "name")
        vid, pid, mfg, prod = _find_usb_info(resolved)
        brightness = _read_int(entry / "brightness", 0)
        max_brightness = max(1, _read_int(entry / "max_brightness", 1))
        devices.append(
            KeyboardLED(
                led_name=entry.name,
                sysfs_path=entry,
                input_name=input_name,
                usb_vid=vid,
                usb_pid=pid,
                usb_manufacturer=mfg,
                usb_product=prod,
                brightness=brightness,
                max_brightness=max_brightness,
            )
        )
    return devices


def _config_path_writable() -> Path:
    """Choose config file path, falling back to XDG_CONFIG inside strict snaps if needed."""
    try:
        CONFIG_DIR.mkdir(parents=True, exist_ok=True)
        return CONFIG_FILE
    except OSError:
        fallback = XDG_CONFIG / "anivia-km180-light"
        fallback.mkdir(parents=True, exist_ok=True)
        return fallback / "config.json"


def config_mtime() -> float:
    for candidate in (CONFIG_FILE, XDG_CONFIG / "anivia-km180-light" / "config.json"):
        try:
            if candidate.is_file():
                return candidate.stat().st_mtime
        except OSError:
            pass
    return 0.0


def load_config() -> dict:
    for candidate in (CONFIG_FILE, XDG_CONFIG / "anivia-km180-light" / "config.json"):
        try:
            if candidate.is_file():
                data = json.loads(candidate.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    return data
        except (OSError, json.JSONDecodeError):
            pass
    return {}


GNOME_EXT_SCHEMA_ID = "org.gnome.shell.extensions.anivia-km180-light"
GNOME_USER_EXT_DIR = REAL_HOME / ".local" / "share" / "gnome-shell" / "extensions" / GNOME_EXT_UUID
GNOME_SYSTEM_EXT_DIR = Path("/usr/share/gnome-shell/extensions") / GNOME_EXT_UUID


def is_gnome_desktop() -> bool:
    """Return True if GNOME Shell is installed or currently active."""
    for env_key in ("XDG_CURRENT_DESKTOP", "DESKTOP_SESSION", "XDG_SESSION_DESKTOP"):
        if "gnome" in os.environ.get(env_key, "").lower():
            return True
    if shutil.which("gnome-shell") or Path("/usr/share/gnome-shell").is_dir():
        return True
    return False


def _find_bundled_extension_dir() -> Path | None:
    """Locate the packaged GNOME Shell extension source directory."""
    candidates: list[Path] = []
    if IS_SNAP and os.environ.get("SNAP"):
        candidates.append(Path(os.environ["SNAP"]) / "share" / "gnome-shell" / "extensions" / GNOME_EXT_UUID)
    candidates.extend([
        SCRIPT_DIR / "gnome-extension" / GNOME_EXT_UUID,
        Path("/usr/share/anivia-km180-light/gnome-extension") / GNOME_EXT_UUID,
        GNOME_SYSTEM_EXT_DIR,
    ])
    for candidate in candidates:
        if (candidate / "metadata.json").is_file() and (candidate / "extension.js").is_file():
            return candidate
    return None


def _read_extension_version(ext_dir: Path) -> int:
    try:
        meta = json.loads((ext_dir / "metadata.json").read_text(encoding="utf-8"))
        return int(meta.get("version", 0))
    except Exception:
        return 0


def get_installed_extension_info() -> tuple[str | None, Path | None, int]:
    """Return (scope, path, version) for installed GNOME extension ('user', 'system', or None)."""
    if (GNOME_USER_EXT_DIR / "metadata.json").is_file():
        return ("user", GNOME_USER_EXT_DIR, _read_extension_version(GNOME_USER_EXT_DIR))
    if (GNOME_SYSTEM_EXT_DIR / "metadata.json").is_file():
        return ("system", GNOME_SYSTEM_EXT_DIR, _read_extension_version(GNOME_SYSTEM_EXT_DIR))
    return (None, None, 0)


def _find_gnome_ext_schemas_dir() -> Path | None:
    for ext_dir in (GNOME_USER_EXT_DIR, GNOME_SYSTEM_EXT_DIR):
        schemas = ext_dir / "schemas"
        if (schemas / "gschemas.compiled").is_file():
            return schemas
    return None


def _enable_gnome_extension_in_shell() -> bool:
    """Enable the GNOME extension in org.gnome.shell enabled-extensions."""
    if not IS_SNAP and shutil.which("gnome-extensions"):
        try:
            proc = subprocess.run(
                ["gnome-extensions", "enable", GNOME_EXT_UUID],
                capture_output=True,
                text=True,
                timeout=3,
            )
            if proc.returncode == 0:
                return True
        except Exception:
            pass

    # Fallback: add directly to org.gnome.shell enabled-extensions via Gio.Settings
    try:
        from gi.repository import Gio  # type: ignore

        src = Gio.SettingsSchemaSource.get_default()
        if src is not None:
            schema = src.lookup("org.gnome.shell", True)
            if schema is not None:
                gs = Gio.Settings.new_full(schema, None, None)
                enabled = list(gs.get_strv("enabled-extensions"))
                if GNOME_EXT_UUID not in enabled:
                    enabled.append(GNOME_EXT_UUID)
                    gs.set_strv("enabled-extensions", enabled)
                    Gio.Settings.sync()
                return True
    except Exception:
        pass
    return False


def install_gnome_extension(force: bool = False) -> tuple[bool, str]:
    """Install/update and enable the bundled GNOME Shell extension for the current user."""
    if not force and not is_gnome_desktop():
        return (False, "GNOME Shell desktop not detected.")

    bundled = _find_bundled_extension_dir()
    if bundled is None:
        return (False, "Bundled GNOME Shell extension files were not found.")

    bundled_ver = _read_extension_version(bundled)
    scope, installed_path, installed_ver = get_installed_extension_info()
    if not force and scope == "system" and installed_ver >= bundled_ver:
        _enable_gnome_extension_in_shell()
        return (True, f"GNOME extension v{installed_ver} is already installed system-wide and enabled.")

    target = GNOME_USER_EXT_DIR
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        if target.exists():
            shutil.rmtree(target)
        shutil.copytree(bundled, target)
        for root, dirs, files in os.walk(target):
            os.chmod(root, 0o755)
            for d in dirs:
                os.chmod(Path(root) / d, 0o755)
            for f in files:
                os.chmod(Path(root) / f, 0o644)
        schemas_dir = target / "schemas"
        if schemas_dir.is_dir() and not (schemas_dir / "gschemas.compiled").is_file():
            if shutil.which("glib-compile-schemas"):
                subprocess.run(["glib-compile-schemas", str(schemas_dir)], capture_output=True, timeout=5)
    except PermissionError:
        if IS_SNAP:
            return (
                False,
                "Grant Snap access first: sudo snap connect anivia-km180-light:dot-local-share-gnome-shell-extensions",
            )
        return (False, f"Permission denied writing to {target}")
    except OSError as exc:
        return (False, f"Failed to install GNOME extension: {exc}")

    _enable_gnome_extension_in_shell()
    _sync_to_gnome_gsettings(load_config())
    return (
        True,
        f"GNOME Shell extension v{bundled_ver} installed & enabled (log out and back in once on Wayland if newly added).",
    )


def uninstall_gnome_extension() -> tuple[bool, str]:
    """Disable and remove user-installed GNOME Shell extension."""
    if not IS_SNAP and shutil.which("gnome-extensions"):
        subprocess.run(["gnome-extensions", "disable", GNOME_EXT_UUID], capture_output=True, timeout=3)
    if GNOME_USER_EXT_DIR.exists():
        try:
            shutil.rmtree(GNOME_USER_EXT_DIR)
            return (True, "Removed user GNOME Shell extension.")
        except OSError as exc:
            return (False, f"Could not remove extension: {exc}")
    if GNOME_SYSTEM_EXT_DIR.exists():
        return (True, "Disabled system GNOME extension (remove the .deb package to delete system files).")
    return (True, "GNOME Shell extension is not installed.")


def maybe_auto_install_gnome_extension() -> tuple[bool, str] | None:
    """Automatically install/update GNOME extension on GNOME desktops when bundled version is newer."""
    if not is_gnome_desktop():
        return None
    bundled = _find_bundled_extension_dir()
    if bundled is None:
        return None
    bundled_ver = _read_extension_version(bundled)
    scope, _path, installed_ver = get_installed_extension_info()
    if scope is not None and installed_ver >= bundled_ver:
        return None
    cfg = load_config()
    if cfg.get("extension_auto_install_declined"):
        return None
    return install_gnome_extension(force=False)


def read_config_raw() -> str:
    for candidate in (CONFIG_FILE, XDG_CONFIG / "anivia-km180-light" / "config.json"):
        try:
            if candidate.is_file():
                return candidate.read_text(encoding="utf-8")
        except OSError:
            pass
    return ""


def _open_gnome_gsettings() -> object | None:
    """Return a Gio.Settings instance for the GNOME extension schema if installed."""
    schemas_dir = _find_gnome_ext_schemas_dir()
    if IS_SNAP or schemas_dir is None:
        return None
    try:
        from gi.repository import Gio  # type: ignore

        source = Gio.SettingsSchemaSource.new_from_directory(
            str(schemas_dir),
            Gio.SettingsSchemaSource.get_default(),
            False,
        )
        if source is None:
            return None
        schema = source.lookup(GNOME_EXT_SCHEMA_ID, True)
        if schema is None:
            return None
        return Gio.Settings.new_full(schema, None, None)
    except Exception:
        return None


def _sync_to_gnome_gsettings(data: dict) -> None:
    """Mirror shared config into the GNOME extension GSettings schema if installed."""
    gs = _open_gnome_gsettings()
    if gs is None:
        return
    try:
        from gi.repository import Gio  # type: ignore

        if isinstance(data.get("keep_on"), bool) and gs.get_boolean("keep-on") != data["keep_on"]:
            gs.set_boolean("keep-on", data["keep_on"])
        if isinstance(data.get("turn_on_startup"), bool) and gs.get_boolean("turn-on-startup") != data["turn_on_startup"]:
            gs.set_boolean("turn-on-startup", data["turn_on_startup"])
        if isinstance(data.get("poll_interval_ms"), (int, float)):
            val = max(200, min(5000, int(round(data["poll_interval_ms"]))))
            if gs.get_int("poll-interval-ms") != val:
                gs.set_int("poll-interval-ms", val)
        if isinstance(data.get("show_indicator"), (int, float)):
            val = max(0, min(2, int(round(data["show_indicator"]))))
            if gs.get_int("show-indicator") != val:
                gs.set_int("show-indicator", val)
        if isinstance(data.get("selected_usb_ids"), list):
            clean = sorted({str(x).lower() for x in data["selected_usb_ids"] if x})
            existing = sorted({str(x).lower() for x in gs.get_strv("selected-usb-ids") if x})
            if clean != existing:
                gs.set_strv("selected-usb-ids", clean)
        Gio.Settings.sync()
    except Exception:
        pass


def save_config(data: dict, sync_gsettings: bool = True) -> str:
    """Atomically write shared config so GUI, CLI, watch daemon, and GNOME extension stay in sync."""
    target = _config_path_writable()
    payload = dict(data)
    payload["updated_at"] = round(time.time(), 3)
    raw = json.dumps(payload, indent=2) + "\n"
    try:
        fd, tmp_name = tempfile.mkstemp(dir=str(target.parent), prefix=".config-", suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(raw)
                fh.flush()
            os.replace(tmp_name, target)
        except Exception:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise
    except OSError:
        target.write_text(raw, encoding="utf-8")

    if sync_gsettings:
        _sync_to_gnome_gsettings(payload)
    return raw


def filter_devices(
    devices: list[KeyboardLED],
    device_filter: str | None = None,
    led_filter: str | None = None,
    selected_usb_ids: list[str] | None = None,
) -> list[KeyboardLED]:
    """Filter discovered keyboard LEDs by CLI flags or saved USB ID selection."""
    if led_filter:
        return [d for d in devices if d.led_name == led_filter]

    if device_filter:
        needle = device_filter.strip().lower()
        return [
            d
            for d in devices
            if needle == d.usb_id
            or needle in d.display_name.lower()
            or needle in d.input_name.lower()
            or needle == d.led_name.lower()
        ]

    if selected_usb_ids:
        wanted = {x.lower() for x in selected_usb_ids if x}
        if wanted:
            matched = [d for d in devices if d.usb_id in wanted or d.led_name.lower() in wanted]
            if matched:
                return matched

    return devices


def _acquire_watch_lock() -> object | None:
    """Acquire a non-blocking single-instance lock for watch mode."""
    runtime_dir = os.environ.get("XDG_RUNTIME_DIR")
    if runtime_dir and Path(runtime_dir).is_dir():
        lock_path = Path(runtime_dir) / "anivia-km180-light-watch.lock"
    else:
        lock_path = Path(tempfile.gettempdir()) / f"anivia-km180-light-watch-{os.getuid()}.lock"

    fh = open(lock_path, "w", encoding="utf-8")
    try:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        fh.write(f"{os.getpid()}\n")
        fh.flush()
        return fh
    except BlockingIOError:
        fh.close()
        return None


class LogindController:
    """Sets LED brightness via systemd-logind D-Bus without requiring root."""

    def __init__(self) -> None:
        self._gio_bus = None
        self._session_path: str | None = None
        self._gio_available = False
        try:
            from gi.repository import Gio, GLib  # type: ignore

            self._Gio = Gio
            self._GLib = GLib
            self._gio_bus = Gio.bus_get_sync(Gio.BusType.SYSTEM, None)
            self._gio_available = True
        except Exception:
            self._gio_available = False

    def _get_session_prop_gio(self, obj_path: str, prop_name: str, default: object = None) -> object:
        if not self._gio_available or self._gio_bus is None:
            return default
        try:
            prop = self._gio_bus.call_sync(
                "org.freedesktop.login1",
                obj_path,
                "org.freedesktop.DBus.Properties",
                "Get",
                self._GLib.Variant("(ss)", ("org.freedesktop.login1.Session", prop_name)),
                self._GLib.VariantType("(v)"),
                self._Gio.DBusCallFlags.NONE,
                1500,
                None,
            )
            return prop.unpack()[0]
        except Exception:
            return default

    def _find_session_path_gio(self) -> str:
        if not self._gio_available or self._gio_bus is None:
            return "/org/freedesktop/login1/session/auto"

        uid = os.getuid()
        try:
            res = self._gio_bus.call_sync(
                "org.freedesktop.login1",
                "/org/freedesktop/login1",
                "org.freedesktop.login1.Manager",
                "ListSessions",
                None,
                self._GLib.VariantType("(a(susso))"),
                self._Gio.DBusCallFlags.NONE,
                1500,
                None,
            )
            sessions = res.unpack()[0]
            seated = [s for s in sessions if s[1] == uid and s[3]]

            best_path: str | None = None
            best_score = -1
            for _sid, _suid, _user, _seat, obj_path in seated:
                active = bool(self._get_session_prop_gio(obj_path, "Active", False))
                state = str(self._get_session_prop_gio(obj_path, "State", ""))
                stype = str(self._get_session_prop_gio(obj_path, "Type", ""))
                score = 0
                if active:
                    score += 10
                if state == "active":
                    score += 5
                if stype in ("wayland", "x11"):
                    score += 3
                if score > best_score:
                    best_score = score
                    best_path = obj_path
            if best_path:
                return best_path
        except Exception:
            pass

        return "/org/freedesktop/login1/session/auto"

    def _find_session_path_cli(self) -> str:
        if shutil.which("loginctl"):
            try:
                uid_str = str(os.getuid())
                out = subprocess.check_output(
                    ["loginctl", "list-sessions", "--no-legend"],
                    text=True,
                    timeout=2,
                )
                candidates: list[tuple[int, str]] = []
                for line in out.splitlines():
                    parts = line.split()
                    if len(parts) >= 4 and parts[1] == uid_str and parts[3] != "-":
                        sid = parts[0]
                        score = 1
                        try:
                            info = subprocess.check_output(
                                ["loginctl", "show-session", sid, "-p", "Active", "-p", "Type"],
                                text=True,
                                timeout=2,
                            )
                            if "Active=yes" in info:
                                score += 10
                            if "Type=wayland" in info or "Type=x11" in info:
                                score += 3
                        except Exception:
                            pass
                        encoded = "".join(
                            f"_{ord(ch):02x}" if not ch.isalpha() else ch for ch in sid
                        )
                        candidates.append((score, f"/org/freedesktop/login1/session/{encoded}"))
                if candidates:
                    candidates.sort(reverse=True)
                    return candidates[0][1]
            except Exception:
                pass
        return "/org/freedesktop/login1/session/auto"

    def set_brightness(self, led: KeyboardLED, on: bool) -> tuple[bool, str]:
        """Set a Scroll Lock LED ON or OFF. Returns (success, method_or_error)."""
        target = led.max_brightness if on else 0
        last_err = ""

        if self._gio_available and self._gio_bus is not None:
            candidates: list[str] = []
            if self._session_path:
                candidates.append(self._session_path)
            discovered = self._find_session_path_gio()
            if discovered not in candidates:
                candidates.append(discovered)
            if "/org/freedesktop/login1/session/auto" not in candidates:
                candidates.append("/org/freedesktop/login1/session/auto")

            for spath in candidates:
                try:
                    self._gio_bus.call_sync(
                        "org.freedesktop.login1",
                        spath,
                        "org.freedesktop.login1.Session",
                        "SetBrightness",
                        self._GLib.Variant("(ssu)", ("leds", led.led_name, target)),
                        None,
                        self._Gio.DBusCallFlags.NONE,
                        2000,
                        None,
                    )
                    self._session_path = spath
                    return (True, "logind-dbus")
                except Exception as exc:
                    last_err = str(exc)
                    if spath == self._session_path:
                        self._session_path = None

        if shutil.which("busctl"):
            spath = self._find_session_path_cli()
            for candidate in dict.fromkeys([spath, "/org/freedesktop/login1/session/auto"]):
                try:
                    proc = subprocess.run(
                        [
                            "busctl",
                            "call",
                            "org.freedesktop.login1",
                            candidate,
                            "org.freedesktop.login1.Session",
                            "SetBrightness",
                            "ssu",
                            "leds",
                            led.led_name,
                            str(target),
                        ],
                        capture_output=True,
                        text=True,
                        timeout=2,
                    )
                    if proc.returncode == 0:
                        return (True, "busctl-logind")
                    if proc.stderr.strip():
                        last_err = proc.stderr.strip()
                except Exception as exc:
                    last_err = str(exc)

        try:
            (led.sysfs_path / "brightness").write_text(f"{target}\n", encoding="utf-8")
            return (True, "sysfs")
        except OSError:
            pass

        if os.environ.get("XDG_SESSION_TYPE") == "x11" and shutil.which("xset"):
            try:
                cmd = ["xset", "led" if on else "-led", "named", "Scroll Lock"]
                proc = subprocess.run(cmd, capture_output=True, text=True, timeout=2)
                if proc.returncode == 0:
                    return (True, "xset")
            except Exception:
                pass

        if IS_SNAP:
            return (
                False,
                "Snap permission denied. Run: sudo snap connect anivia-km180-light:login-session-control && sudo snap connect anivia-km180-light:hardware-observe",
            )

        return (
            False,
            f"Could not set {led.led_name} ({last_err or 'logind D-Bus and sysfs write denied'}).",
        )


def _get_exec_command(subcommand: str, device_filter: str | None = None) -> list[str]:
    """Return the best command vector for autostart / systemd entries."""
    if IS_SNAP:
        cmd = ["anivia-km180-light"]
    elif Path("/usr/bin/anivia-km180-light").is_file() and str(Path(__file__).resolve()).startswith("/usr/lib/"):
        cmd = ["/usr/bin/anivia-km180-light"]
    else:
        cmd = [sys.executable, str(Path(__file__).resolve())]
    if device_filter:
        cmd.extend(["--device", device_filter])
    cmd.append(subcommand)
    return cmd


def is_autostart_enabled() -> bool:
    return AUTOSTART_FILE.is_file()


def set_autostart(enabled: bool, device_filter: str | None = None) -> tuple[bool, str]:
    """Create or remove XDG autostart .desktop entry (one-shot turn-on at login)."""
    if not enabled:
        try:
            AUTOSTART_FILE.unlink(missing_ok=True)
            return (True, "Autostart entry removed.")
        except OSError as exc:
            return (False, f"Could not remove autostart entry: {exc}")

    try:
        AUTOSTART_FILE.parent.mkdir(parents=True, exist_ok=True)
        # Use one-shot 'on' at login so autostart never spawns a duplicate competing watch daemon.
        cmd_parts = _get_exec_command("on", device_filter=device_filter)
        exec_line = " ".join(shlex.quote(p) for p in cmd_parts)

        icon_value = "anivia-km180-light"
        if not IS_SNAP and not str(Path(__file__).resolve()).startswith("/usr/lib/"):
            icon_value = str(ICON_PATH) if ICON_PATH.is_file() else "input-keyboard"

        desktop_content = (
            "[Desktop Entry]\n"
            "Type=Application\n"
            f"Name={APP_NAME}\n"
            "Comment=Turn on Anivia KM180 keyboard backlight at login\n"
            f"Exec={exec_line}\n"
            f"Icon={icon_value}\n"
            "Terminal=false\n"
            "Categories=Settings;HardwareSettings;\n"
            "X-GNOME-Autostart-enabled=true\n"
        )
        AUTOSTART_FILE.write_text(desktop_content, encoding="utf-8")
        return (True, "Autostart enabled for login.")
    except OSError as exc:
        if IS_SNAP:
            return (False, "Connect autostart plug: sudo snap connect anivia-km180-light:dot-config-autostart")
        return (False, f"Could not write autostart entry: {exc}")


def can_manage_systemd_user() -> bool:
    if IS_SNAP or not shutil.which("systemctl"):
        return False
    try:
        proc = subprocess.run(
            ["systemctl", "--user", "is-system-running"],
            capture_output=True,
            text=True,
            timeout=2,
        )
        return proc.stdout.strip() in ("running", "degraded", "starting")
    except Exception:
        return False


def is_background_guard_active() -> bool:
    """Return True if the systemd user background guard service is running."""
    if IS_SNAP or not shutil.which("systemctl"):
        return False
    try:
        proc = subprocess.run(
            ["systemctl", "--user", "is-active", SERVICE_NAME],
            capture_output=True,
            text=True,
            timeout=2,
        )
        return proc.returncode == 0
    except Exception:
        return False


def set_background_guard(enabled: bool) -> tuple[bool, str]:
    """Enable/start or stop/disable the systemd --user background Wayland guard."""
    if IS_SNAP or not shutil.which("systemctl"):
        return (False, "Systemd user services are unavailable inside Snap; use the GNOME extension or in-app guard.")

    if not enabled:
        subprocess.run(
            ["systemctl", "--user", "disable", "--now", SERVICE_NAME],
            capture_output=True,
            text=True,
            timeout=5,
        )
        return (True, "Background Wayland guard stopped.")

    SYSTEMD_USER_DIR.mkdir(parents=True, exist_ok=True)
    exec_start = " ".join(shlex.quote(p) for p in _get_exec_command("watch"))
    unit = (
        "[Unit]\n"
        "Description=Anivia KM180 Keyboard Backlight Guard\n"
        "After=graphical-session.target\n\n"
        "[Service]\n"
        "Type=simple\n"
        f"ExecStart={exec_start}\n"
        "Restart=on-failure\n"
        "RestartSec=2\n\n"
        "[Install]\n"
        "WantedBy=default.target\n"
    )
    SERVICE_FILE.write_text(unit, encoding="utf-8")

    subprocess.run(["systemctl", "--user", "daemon-reload"], capture_output=True, timeout=5)
    proc = subprocess.run(
        ["systemctl", "--user", "enable", "--now", SERVICE_NAME],
        capture_output=True,
        text=True,
        timeout=5,
    )
    if proc.returncode == 0:
        return (True, "Background guard running (stays active after closing app).")
    return (False, proc.stderr.strip() or "Failed to start systemd user service.")


def print_status(devices: list[KeyboardLED]) -> None:
    if not devices:
        print("No keyboard Scroll Lock LEDs found in /sys/class/leds.")
        return

    print(f"Detected {len(devices)} keyboard Scroll Lock LED(s):")
    for dev in devices:
        state = "ON " if dev.is_on else "OFF"
        uid = dev.usb_id or "unknown"
        print(f"  [{state}] {dev.led_name:<22} USB {uid:<10} {dev.display_name}")


def cmd_set_state(
    controller: LogindController,
    state: str,
    device_filter: str | None,
    led_filter: str | None,
    use_saved_filter: bool = True,
) -> int:
    devices = discover_keyboards()
    cfg = load_config()
    selected = cfg.get("selected_usb_ids") if (use_saved_filter and not device_filter and not led_filter) else None
    targets = filter_devices(
        devices,
        device_filter=device_filter,
        led_filter=led_filter,
        selected_usb_ids=selected,
    )

    if not targets:
        print("Error: No matching keyboard LED found.", file=sys.stderr)
        if devices:
            print_status(devices)
        return 1

    if state == "toggle":
        want_on = not any(d.is_on for d in targets)
    else:
        want_on = state == "on"

    # Update shared config BEFORE writing LEDs so watch daemons and the GNOME extension do not fight us.
    disabled = {x.lower() for x in cfg.get("disabled_usb_ids", []) if isinstance(x, str)}
    if device_filter or led_filter:
        for dev in targets:
            if want_on:
                disabled.discard(dev.key)
            else:
                disabled.add(dev.key)
        cfg["disabled_usb_ids"] = sorted(disabled)
        if want_on:
            cfg["desired_on"] = True
    else:
        cfg["desired_on"] = want_on
        if want_on:
            cfg["disabled_usb_ids"] = []
        else:
            cfg["keep_on"] = False
    save_config(cfg)

    ok_count = 0
    for dev in targets:
        ok, detail = controller.set_brightness(dev, want_on)
        label = "ON" if want_on else "OFF"
        if ok:
            ok_count += 1
            print(f"{dev.led_name} ({dev.display_name} [{dev.usb_id or 'local'}]) -> {label} ({detail})")
        else:
            print(f"FAILED: {dev.led_name}: {detail}", file=sys.stderr)

    return 0 if ok_count > 0 else 1


def cmd_watch(
    controller: LogindController,
    device_filter: str | None,
    led_filter: str | None,
    interval: float,
) -> int:
    """Single-instance background watcher that respects shared config.json state."""
    lock_fh = _acquire_watch_lock()
    if lock_fh is None:
        print("Another anivia-km180-light watch instance is already running; exiting.", flush=True)
        return 0

    stop = False

    def _handle_signal(_signum: int, _frame: object) -> None:
        nonlocal stop
        stop = True

    signal.signal(signal.SIGINT, _handle_signal)
    signal.signal(signal.SIGTERM, _handle_signal)

    print(f"Watching keyboard Scroll Lock LEDs every {interval:.2f}s (Ctrl+C to stop)...", flush=True)
    try:
        while not stop:
            cfg = load_config()
            # Respect dynamic guard interval from shared config (synced with GUI & GNOME extension)
            cfg_interval_ms = cfg.get("poll_interval_ms")
            sleep_sec = (
                max(0.2, min(5.0, float(cfg_interval_ms) / 1000.0))
                if isinstance(cfg_interval_ms, (int, float))
                else interval
            )
            # Respect explicit OFF / paused guard from GUI, CLI, or GNOME extension!
            guard_active = bool(cfg.get("keep_on", True)) and bool(cfg.get("desired_on", True))
            if guard_active:
                disabled = {x.lower() for x in cfg.get("disabled_usb_ids", []) if isinstance(x, str)}
                devices = discover_keyboards()
                targets = filter_devices(
                    devices,
                    device_filter=device_filter,
                    led_filter=led_filter,
                    selected_usb_ids=None if (device_filter or led_filter) else cfg.get("selected_usb_ids"),
                )
                for dev in targets:
                    if dev.key in disabled:
                        continue
                    if not dev.is_on:
                        ok, detail = controller.set_brightness(dev, True)
                        if ok:
                            print(
                                f"Restored ON: {dev.led_name} ({dev.display_name} [{dev.usb_id or 'local'}]) via {detail}",
                                flush=True,
                            )
            time.sleep(sleep_sec)
    finally:
        try:
            lock_fh.close()
        except Exception:
            pass

    return 0


def create_main_window(app: object, controller: LogindController) -> object:
    """Instantiate the main GTK4 + Libadwaita window."""
    import gi

    gi.require_version("Gtk", "4.0")
    gi.require_version("Gdk", "4.0")
    gi.require_version("Adw", "1")
    from gi.repository import Adw, Gio, GLib, Gtk

    class LightWindow(Adw.ApplicationWindow):
        def __init__(self, app: Adw.Application) -> None:
            super().__init__(application=app, title=APP_NAME)
            self.set_default_size(500, 680)
            self.set_size_request(400, 500)

            self.config = load_config()
            self._last_cfg_raw = read_config_raw()
            self._syncing_gsettings = False
            self._gnome_gs = _open_gnome_gsettings()
            self._config_monitor = None
            self.keep_on = bool(self.config.get("keep_on", False))
            self.desired_on = bool(self.config.get("desired_on", True))
            self.poll_interval_ms = max(200, min(5000, int(self.config.get("poll_interval_ms", 500))))
            self.show_indicator = max(0, min(2, int(self.config.get("show_indicator", 0))))
            self.selected_ids: set[str] = {
                x.lower() for x in self.config.get("selected_usb_ids", []) if isinstance(x, str)
            }
            self.disabled_ids: set[str] = {
                x.lower() for x in self.config.get("disabled_usb_ids", []) if isinstance(x, str)
            }
            self._updating_ui = False
            self._device_rows: list[tuple[KeyboardLED, Gtk.Switch, Gtk.CheckButton, Gtk.Label]] = []
            self._systemd_supported = can_manage_systemd_user()
            self._is_gnome = is_gnome_desktop()
            self._gnome_ext_installed = _find_gnome_ext_schemas_dir() is not None
            self._poll_source_id = 0
            self._service_sync_tick = 0

            self._install_actions()
            self._build_ui()
            self._refresh_devices()
            self._setup_live_monitors()
            self.connect("close-request", self._on_close_request)

            # Auto-install/update GNOME Shell extension on GNOME desktops (including Snap!)
            auto_res = maybe_auto_install_gnome_extension()
            if auto_res is not None:
                ok, msg = auto_res
                self._refresh_extension_row()
                if ok:
                    self._toast(msg, timeout=4)

            self._restart_poll_timer()

        def _setup_live_monitors(self) -> None:
            # Instant FileMonitor on ~/.config/anivia-km180-light/config.json
            try:
                cfg_dir = _config_path_writable().parent
                gfile = Gio.File.new_for_path(str(cfg_dir))
                self._config_monitor = gfile.monitor_directory(Gio.FileMonitorFlags.NONE, None)
                self._config_monitor.connect("changed", self._on_config_file_changed)
            except Exception:
                self._config_monitor = None

            # Direct GSettings listener so changes made via GNOME Shell / dconf sync instantly
            if self._gnome_gs is not None:
                try:
                    self._gnome_gs.connect("changed", self._on_gsettings_changed)
                except Exception:
                    pass

        def _on_config_file_changed(self, _mon: object, file: object, _other: object, _ev: object) -> None:
            if file is not None and file.get_basename() == "config.json":
                self._sync_external_config()

        def _on_gsettings_changed(self, gs: object, key: str) -> None:
            if self._syncing_gsettings or self._updating_ui:
                return
            self._updating_ui = True
            changed = False
            if key == "keep-on":
                val = gs.get_boolean("keep-on")
                if self.keep_on != val:
                    self.keep_on = val
                    self.keep_on_row.set_active(val)
                    changed = True
            elif key == "poll-interval-ms":
                val = max(200, min(5000, gs.get_int("poll-interval-ms")))
                if self.poll_interval_ms != val:
                    self.poll_interval_ms = val
                    self.interval_row.set_value(val)
                    self._restart_poll_timer()
                    changed = True
            elif key == "show-indicator":
                val = max(0, min(2, gs.get_int("show-indicator")))
                if self.show_indicator != val:
                    self.show_indicator = val
                    self.indicator_row.set_selected(val)
                    changed = True
            elif key == "selected-usb-ids":
                vals = {x.lower() for x in gs.get_strv("selected-usb-ids") if x}
                if self.selected_ids != vals:
                    self.selected_ids = vals
                    for dev, _sw, check, _badge in self._device_rows:
                        check.set_active((not self.selected_ids) or (dev.key in self.selected_ids))
                    changed = True
            elif key == "turn-on-startup":
                val = gs.get_boolean("turn-on-startup")
                if self.autostart_row.get_active() != val:
                    set_autostart(val)
                    self.autostart_row.set_active(val)
                    changed = True
            self._updating_ui = False
            if changed:
                self._save_state(sync_gsettings=False)

        def _on_close_request(self, *_args: object) -> bool:
            if self._poll_source_id:
                GLib.Source.remove(self._poll_source_id)
                self._poll_source_id = 0
            if self._config_monitor is not None:
                self._config_monitor.cancel()
                self._config_monitor = None
            return False

        def _install_actions(self) -> None:
            toggle_act = Gio.SimpleAction.new("toggle", None)
            toggle_act.connect("activate", lambda *_: self._toggle_selected())
            self.add_action(toggle_act)

            refresh_act = Gio.SimpleAction.new("refresh", None)
            refresh_act.connect("activate", lambda *_: self._refresh_devices(show_toast=True))
            self.add_action(refresh_act)

            about_act = Gio.SimpleAction.new("about", None)
            about_act.connect("activate", lambda *_: self._show_about())
            self.add_action(about_act)

        def _build_ui(self) -> None:
            self.toast_overlay = Adw.ToastOverlay()
            toolbar_view = Adw.ToolbarView()

            header = Adw.HeaderBar()
            refresh_btn = Gtk.Button(
                icon_name="view-refresh-symbolic",
                tooltip_text="Refresh USB Keyboards (Ctrl+R)",
            )
            refresh_btn.connect("clicked", lambda *_: self._refresh_devices(show_toast=True))
            header.pack_start(refresh_btn)

            menu = Gio.Menu()
            menu.append("Toggle Backlight (Ctrl+T)", "win.toggle")
            menu.append("Refresh Keyboards (Ctrl+R)", "win.refresh")
            menu.append("About Anivia KM180 Light", "win.about")
            menu_btn = Gtk.MenuButton(
                icon_name="open-menu-symbolic",
                menu_model=menu,
                tooltip_text="Main Menu",
            )
            header.pack_end(menu_btn)
            toolbar_view.add_top_bar(header)

            scroll = Gtk.ScrolledWindow(hscrollbar_policy=Gtk.PolicyType.NEVER)
            clamp = Adw.Clamp(
                maximum_size=540,
                margin_top=14,
                margin_bottom=24,
                margin_start=16,
                margin_end=16,
            )
            content = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=18)

            # Hero Card with RGB Glow Strip + Big Power Toggle Button
            self.hero_card = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=10)
            self.hero_card.add_css_class("hero-card")

            self.rgb_strip = Gtk.Box()
            self.rgb_strip.add_css_class("rgb-strip")
            self.hero_card.append(self.rgb_strip)

            self.power_btn = Gtk.Button(
                halign=Gtk.Align.CENTER,
                tooltip_text="Click to Toggle Keyboard Backlight (Ctrl+T)",
            )
            self.power_btn.add_css_class("power-circle")
            self.power_icon = Gtk.Image.new_from_icon_name("display-brightness-symbolic")
            self.power_icon.set_pixel_size(36)
            self.power_btn.set_child(self.power_icon)
            self.power_btn.connect("clicked", lambda *_: self._toggle_selected())
            self.hero_card.append(self.power_btn)

            self.status_label = Gtk.Label(label="Keyboard Backlight")
            self.status_label.add_css_class("title-2")
            self.status_label.set_margin_top(4)
            self.hero_card.append(self.status_label)

            self.status_subtitle = Gtk.Label(label="Anivia KM180 Scroll Lock LED Controller")
            self.status_subtitle.add_css_class("dim-label")
            self.hero_card.append(self.status_subtitle)

            btn_row = Gtk.Box(
                orientation=Gtk.Orientation.HORIZONTAL,
                spacing=10,
                halign=Gtk.Align.CENTER,
            )
            btn_row.set_margin_top(8)

            self.btn_on = Gtk.Button(label="Turn Light On")
            self.btn_on.add_css_class("suggested-action")
            self.btn_on.add_css_class("pill")
            self.btn_on.connect("clicked", lambda *_: self._set_selected(True))
            btn_row.append(self.btn_on)

            self.btn_off = Gtk.Button(label="Turn Light Off")
            self.btn_off.add_css_class("pill")
            self.btn_off.connect("clicked", lambda *_: self._set_selected(False))
            btn_row.append(self.btn_off)

            self.hero_card.append(btn_row)
            content.append(self.hero_card)

            # Automation & Wayland Guard Group
            guard_group = Adw.PreferencesGroup(
                title="Automation &amp; Wayland Guard",
                description="Wayland resets Scroll Lock when Caps Lock or Num Lock is pressed. Keep the guard on to restore the backlight automatically.",
            )

            self.bg_guard_row = Adw.SwitchRow(
                title="Keep Light On in Background",
                subtitle="Runs a single-instance systemd user service even after closing this window",
            )
            self.bg_guard_row.set_active(is_background_guard_active())
            self.bg_guard_row.set_visible(self._systemd_supported)
            self.bg_guard_row.connect("notify::active", self._on_bg_guard_changed)
            guard_group.add(self.bg_guard_row)

            self.keep_on_row = Adw.SwitchRow(
                title="Wayland Guard (Keep Light On)",
                subtitle="Auto-restores the backlight immediately when Caps Lock, Num Lock, or USB replug resets it",
            )
            self.keep_on_row.set_active(self.keep_on)
            self.keep_on_row.connect("notify::active", self._on_keep_on_changed)
            guard_group.add(self.keep_on_row)

            self.autostart_row = Adw.SwitchRow(
                title="Turn On Automatically at Login",
                subtitle="Adds a login startup entry to light up your keyboard on sign-in",
            )
            self.autostart_row.set_active(is_autostart_enabled())
            self.autostart_row.connect("notify::active", self._on_autostart_changed)
            guard_group.add(self.autostart_row)

            self.interval_row = Adw.SpinRow(
                title="Guard Check Interval (ms)",
                subtitle="How often to check if Wayland reset Scroll Lock (synced with GNOME extension)",
                adjustment=Gtk.Adjustment(
                    lower=200,
                    upper=5000,
                    step_increment=100,
                    page_increment=500,
                    value=self.poll_interval_ms,
                ),
            )
            self.interval_row.connect("notify::value", self._on_interval_changed)
            guard_group.add(self.interval_row)

            indicator_model = Gtk.StringList.new([
                "Always Show",
                "Show Only When Light is ON",
                "Hide Top Bar Icon",
            ])
            self.indicator_row = Adw.ComboRow(
                title="GNOME Top Bar Icon",
                subtitle="Synced with the Anivia KM180 Light GNOME Shell extension",
                model=indicator_model,
                selected=self.show_indicator,
            )
            self.indicator_row.set_visible(self._gnome_ext_installed)
            self.indicator_row.connect("notify::selected", self._on_indicator_changed)
            guard_group.add(self.indicator_row)

            # GNOME Shell Extension status & installer row (visible on GNOME desktops)
            self.ext_row = Adw.ActionRow(
                title="GNOME Shell Extension",
                subtitle="Checking extension status...",
            )
            self.ext_action_btn = Gtk.Button(label="Install", valign=Gtk.Align.CENTER)
            self.ext_action_btn.add_css_class("pill")
            self.ext_action_btn.connect("clicked", self._on_install_extension_clicked)
            self.ext_row.add_suffix(self.ext_action_btn)
            self.ext_row.set_visible(self._is_gnome and _find_bundled_extension_dir() is not None)
            guard_group.add(self.ext_row)
            self._refresh_extension_row()

            content.append(guard_group)

            # Detected Keyboards Group
            self.devices_group = Adw.PreferencesGroup(
                title="Connected USB Keyboards",
                description="Toggle each switch to test which device is your Anivia KM180. Checked keyboards respond to the main buttons and guard.",
            )
            self.devices_list_box = Gtk.ListBox()
            self.devices_list_box.set_selection_mode(Gtk.SelectionMode.NONE)
            self.devices_list_box.add_css_class("boxed-list")
            self.devices_group.add(self.devices_list_box)
            content.append(self.devices_group)

            clamp.set_child(content)
            scroll.set_child(clamp)
            toolbar_view.set_content(scroll)
            self.toast_overlay.set_child(toolbar_view)
            self.set_content(self.toast_overlay)

        def _toast(self, message: str, timeout: int = 2) -> None:
            toast = Adw.Toast.new(message)
            toast.set_timeout(timeout)
            self.toast_overlay.add_toast(toast)

        def _restart_poll_timer(self) -> None:
            if self._poll_source_id:
                GLib.Source.remove(self._poll_source_id)
                self._poll_source_id = 0
            self._poll_source_id = GLib.timeout_add(self.poll_interval_ms, self._poll_tick)

        def _save_state(self, sync_gsettings: bool = True) -> None:
            self.config["desired_on"] = self.desired_on
            self.config["keep_on"] = self.keep_on
            self.config["bg_guard_enabled"] = self.bg_guard_row.get_active() if self._systemd_supported else False
            self.config["autostart_enabled"] = self.autostart_row.get_active()
            self.config["turn_on_startup"] = self.autostart_row.get_active()
            self.config["poll_interval_ms"] = self.poll_interval_ms
            self.config["show_indicator"] = self.show_indicator
            self.config["selected_usb_ids"] = sorted(self.selected_ids)
            self.config["disabled_usb_ids"] = sorted(self.disabled_ids)
            self._syncing_gsettings = True
            try:
                self._last_cfg_raw = save_config(self.config, sync_gsettings=sync_gsettings)
            finally:
                self._syncing_gsettings = False

        def _sync_external_config(self) -> None:
            """Pick up changes written by CLI or GNOME Shell extension without fighting."""
            raw = read_config_raw()
            if not raw or raw == self._last_cfg_raw:
                return
            self._last_cfg_raw = raw
            try:
                cfg = json.loads(raw)
                if not isinstance(cfg, dict):
                    return
            except json.JSONDecodeError:
                return
            self.config = cfg
            self.keep_on = bool(cfg.get("keep_on", self.keep_on))
            self.desired_on = bool(cfg.get("desired_on", self.desired_on))
            new_interval = max(200, min(5000, int(cfg.get("poll_interval_ms", self.poll_interval_ms))))
            interval_changed = new_interval != self.poll_interval_ms
            self.poll_interval_ms = new_interval
            self.show_indicator = max(0, min(2, int(cfg.get("show_indicator", self.show_indicator))))
            self.selected_ids = {
                x.lower() for x in cfg.get("selected_usb_ids", []) if isinstance(x, str)
            }
            self.disabled_ids = {
                x.lower() for x in cfg.get("disabled_usb_ids", []) if isinstance(x, str)
            }
            self._updating_ui = True
            if self.keep_on_row.get_active() != self.keep_on:
                self.keep_on_row.set_active(self.keep_on)
            auto_on = is_autostart_enabled()
            if self.autostart_row.get_active() != auto_on:
                self.autostart_row.set_active(auto_on)
            if self._systemd_supported:
                svc_on = is_background_guard_active()
                if self.bg_guard_row.get_active() != svc_on:
                    self.bg_guard_row.set_active(svc_on)
            if int(round(self.interval_row.get_value())) != self.poll_interval_ms:
                self.interval_row.set_value(self.poll_interval_ms)
            if self.indicator_row.get_selected() != self.show_indicator:
                self.indicator_row.set_selected(self.show_indicator)
            for dev, _sw, check, _badge in self._device_rows:
                wanted = (not self.selected_ids) or (dev.key in self.selected_ids)
                if check.get_active() != wanted:
                    check.set_active(wanted)
            self._updating_ui = False
            if interval_changed:
                self._restart_poll_timer()

        def _on_interval_changed(self, row: Adw.SpinRow, _pspec: object) -> None:
            if self._updating_ui:
                return
            self.poll_interval_ms = max(200, min(5000, int(round(row.get_value()))))
            self._save_state()
            self._restart_poll_timer()

        def _refresh_extension_row(self) -> None:
            if not hasattr(self, "ext_row"):
                return
            bundled = _find_bundled_extension_dir()
            bundled_ver = _read_extension_version(bundled) if bundled else 0
            scope, _path, installed_ver = get_installed_extension_info()
            self._gnome_ext_installed = _find_gnome_ext_schemas_dir() is not None
            self.indicator_row.set_visible(self._gnome_ext_installed)

            if scope is None:
                self.ext_row.set_subtitle("Not installed — adds Quick Settings toggle &amp; top-bar indicator")
                self.ext_action_btn.set_label("Install")
                self.ext_action_btn.add_css_class("suggested-action")
            elif installed_ver < bundled_ver:
                self.ext_row.set_subtitle(f"Installed v{installed_ver} ({scope}) — update v{bundled_ver} available")
                self.ext_action_btn.set_label("Update")
                self.ext_action_btn.add_css_class("suggested-action")
            else:
                self.ext_row.set_subtitle(f"Installed v{installed_ver} ({scope}) — synced with app settings")
                self.ext_action_btn.set_label("Reinstall")
                self.ext_action_btn.remove_css_class("suggested-action")

        def _on_install_extension_clicked(self, _btn: Gtk.Button) -> None:
            ok, msg = install_gnome_extension(force=True)
            self._refresh_extension_row()
            self._toast(msg, timeout=5)

        def _on_indicator_changed(self, row: Adw.ComboRow, _pspec: object) -> None:
            if self._updating_ui:
                return
            self.show_indicator = max(0, min(2, int(row.get_selected())))
            self._save_state()

        def _on_bg_guard_changed(self, row: Adw.SwitchRow, _pspec: object) -> None:
            if self._updating_ui:
                return
            enabled = row.get_active()
            ok, msg = set_background_guard(enabled)
            if ok:
                if enabled:
                    self.keep_on = True
                    self.desired_on = True
                    self._updating_ui = True
                    self.keep_on_row.set_active(True)
                    self._updating_ui = False
                self._save_state()
                self._toast(msg, timeout=3)
                if enabled:
                    self._set_selected(True, silent=True)
            else:
                self._updating_ui = True
                row.set_active(not enabled)
                self._updating_ui = False
                self._toast(msg, timeout=4)

        def _on_keep_on_changed(self, row: Adw.SwitchRow, _pspec: object) -> None:
            if self._updating_ui:
                return
            self.keep_on = row.get_active()
            if self.keep_on:
                self.desired_on = True
            self._save_state()
            if self.keep_on:
                self._set_selected(True, silent=True)
                self._toast("Wayland guard enabled")
            else:
                self._toast("Wayland guard paused")

        def _on_autostart_changed(self, row: Adw.SwitchRow, _pspec: object) -> None:
            if self._updating_ui:
                return
            enabled = row.get_active()
            ok, msg = set_autostart(enabled)
            if not ok:
                self._updating_ui = True
                row.set_active(not enabled)
                self._updating_ui = False
            else:
                self._save_state()
            self._toast(msg, timeout=3)

        def _clear_list_box(self) -> None:
            while True:
                child = self.devices_list_box.get_first_child()
                if child is None:
                    break
                self.devices_list_box.remove(child)
            self._device_rows.clear()

        def _refresh_devices(self, show_toast: bool = False) -> None:
            self._updating_ui = True
            self._clear_list_box()
            devices = discover_keyboards()

            if not devices:
                empty_row = Adw.ActionRow(
                    title="No USB keyboards found",
                    subtitle="Plug in your Anivia KM180 keyboard and click Refresh.",
                )
                self.devices_list_box.append(empty_row)
                self._update_hero(devices)
                self._updating_ui = False
                if show_toast:
                    self._toast("No keyboard Scroll Lock LEDs detected")
                return

            for dev in devices:
                key = dev.key
                is_checked = (not self.selected_ids) or (key in self.selected_ids)
                row = Adw.ActionRow(
                    title=dev.display_name,
                    subtitle=f"USB {dev.usb_id or 'local'}  •  {dev.led_name}",
                )

                check = Gtk.CheckButton(
                    active=is_checked,
                    valign=Gtk.Align.CENTER,
                    tooltip_text="Include in master toggle and Wayland guard",
                )
                check.connect("toggled", self._on_check_toggled, key)
                row.add_prefix(check)

                badge = Gtk.Label(
                    label="ON" if dev.is_on else "OFF",
                    valign=Gtk.Align.CENTER,
                )
                badge.add_css_class("status-badge")
                badge.add_css_class("status-badge-on" if dev.is_on else "status-badge-off")
                row.add_suffix(badge)

                sw = Gtk.Switch(active=dev.is_on, valign=Gtk.Align.CENTER)
                sw.connect("state-set", self._on_device_switch, dev)
                row.add_suffix(sw)

                self.devices_list_box.append(row)
                self._device_rows.append((dev, sw, check, badge))

            self._update_hero(devices)
            self._updating_ui = False
            if show_toast:
                self._toast(f"Detected {len(devices)} keyboard(s)")

        def _on_check_toggled(self, check: Gtk.CheckButton, key: str) -> None:
            if self._updating_ui:
                return
            all_keys = {d.key for d, _, _, _ in self._device_rows}
            if not self.selected_ids:
                self.selected_ids = set(all_keys)

            if check.get_active():
                self.selected_ids.add(key)
            else:
                self.selected_ids.discard(key)

            # Normalize: if every live keyboard is checked (or none), store [] meaning "all keyboards"
            if all_keys and (all_keys.issubset(self.selected_ids) or not (self.selected_ids & all_keys)):
                self.selected_ids.clear()
            else:
                self.selected_ids &= all_keys

            self._save_state()
            self._update_hero([d for d, _, _, _ in self._device_rows])

        def _on_device_switch(self, _sw: Gtk.Switch, state: bool, dev: KeyboardLED) -> bool:
            if self._updating_ui:
                return False

            if state:
                self.disabled_ids.discard(dev.key)
                self.desired_on = True
            else:
                self.disabled_ids.add(dev.key)
                # Only pause global guard if every selected keyboard is now disabled/off
                selected_keys = {d.key for d in self._get_selected_devices()}
                if selected_keys and selected_keys.issubset(self.disabled_ids):
                    self.keep_on = False
                    self.desired_on = False
                    self._updating_ui = True
                    self.keep_on_row.set_active(False)
                    self._updating_ui = False

            self._save_state()

            ok, detail = controller.set_brightness(dev, state)
            if ok:
                dev.brightness = dev.max_brightness if state else 0
                self._sync_switches()
                self._toast(f"{dev.display_name} turned {'ON' if state else 'OFF'}")
                return False
            self._toast(f"Error: {detail}", timeout=4)
            return True

        def _get_selected_devices(self) -> list[KeyboardLED]:
            current = [d for d, _, _, _ in self._device_rows]
            if not self.selected_ids:
                return current
            matched = [d for d in current if d.key in self.selected_ids]
            return matched if matched else current

        def _toggle_selected(self) -> None:
            targets = self._get_selected_devices()
            any_on = any(d.is_on for d in targets)
            self._set_selected(not any_on)

        def _set_selected(self, on: bool, silent: bool = False) -> None:
            self.desired_on = on
            if on:
                self.disabled_ids.clear()
            else:
                if self.keep_on:
                    self.keep_on = False
                    self._updating_ui = True
                    self.keep_on_row.set_active(False)
                    self._updating_ui = False
            self._save_state()

            targets = self._get_selected_devices()
            if not targets:
                if not silent:
                    self._toast("No keyboard selected")
                return

            changed = 0
            last_detail = ""
            for dev in targets:
                ok, detail = controller.set_brightness(dev, on)
                last_detail = detail
                if ok:
                    changed += 1
                    dev.brightness = dev.max_brightness if on else 0

            self._sync_switches()
            if not silent:
                if changed:
                    self._toast(f"Backlight turned {'ON' if on else 'OFF'} ({changed} keyboard{'s' if changed != 1 else ''})")
                else:
                    self._toast(f"Failed: {last_detail}", timeout=4)

        def _sync_switches(self) -> None:
            self._updating_ui = True
            for dev, sw, _check, badge in self._device_rows:
                dev.brightness = _read_int(dev.sysfs_path / "brightness", 0)
                if sw.get_active() != dev.is_on:
                    sw.set_active(dev.is_on)
                badge.set_label("ON" if dev.is_on else "OFF")
                if dev.is_on:
                    badge.remove_css_class("status-badge-off")
                    badge.add_css_class("status-badge-on")
                else:
                    badge.remove_css_class("status-badge-on")
                    badge.add_css_class("status-badge-off")
            self._update_hero([d for d, _, _, _ in self._device_rows])
            self._updating_ui = False

        def _update_hero(self, devices: list[KeyboardLED]) -> None:
            selected = [d for d in devices if not self.selected_ids or d.key in self.selected_ids] or devices
            lit_count = sum(1 for d in selected if d.is_on)
            any_on = lit_count > 0

            for widget in (self.hero_card, self.rgb_strip, self.power_btn):
                if any_on:
                    widget.add_css_class("light-on")
                else:
                    widget.remove_css_class("light-on")

            if not devices:
                self.status_label.set_label("No Keyboard Detected")
                self.status_subtitle.set_label("Connect your Anivia KM180 via USB and click Refresh")
            elif any_on:
                self.status_label.set_label("Backlight is ON")
                self.status_subtitle.set_label(
                    f"{lit_count} of {len(selected)} selected keyboard{'s' if len(selected) != 1 else ''} lit"
                )
            else:
                self.status_label.set_label("Backlight is OFF")
                self.status_subtitle.set_label("Click the power button or Turn Light On")

        def _poll_tick(self) -> bool:
            self._sync_external_config()

            self._service_sync_tick = (self._service_sync_tick + 1) % 6
            if self._service_sync_tick == 0:
                self._updating_ui = True
                auto_on = is_autostart_enabled()
                if self.autostart_row.get_active() != auto_on:
                    self.autostart_row.set_active(auto_on)
                if self._systemd_supported:
                    svc_on = is_background_guard_active()
                    if self.bg_guard_row.get_active() != svc_on:
                        self.bg_guard_row.set_active(svc_on)
                self._updating_ui = False

            live = discover_keyboards()
            live_names = [d.led_name for d in live]
            shown_names = [d.led_name for d, _, _, _ in self._device_rows]

            if live_names != shown_names:
                self._refresh_devices()

            if self.keep_on and self.desired_on:
                for dev in self._get_selected_devices():
                    if dev.key in self.disabled_ids:
                        continue
                    if _read_int(dev.sysfs_path / "brightness", 0) == 0:
                        controller.set_brightness(dev, True)

            self._sync_switches()
            return True

        def _show_about(self) -> None:
            about = Adw.AboutDialog(
                application_name=APP_NAME,
                version=APP_VERSION,
                developer_name="Grouvya",
                license_type=Gtk.License.MIT_X11,
                website="https://github.com/Grouvya/AniviaKM180Light",
                issue_url="https://github.com/Grouvya/AniviaKM180Light/issues",
                comments="Control the Anivia KM180 keyboard backlight on Wayland and X11 without root privileges.",
                application_icon="anivia-km180-light",
            )
            about.present(self)

    return LightWindow(app)


def run_gui(controller: LogindController) -> int:
    """Launch the GTK4 + Libadwaita desktop GUI application."""
    try:
        import gi

        gi.require_version("Gtk", "4.0")
        gi.require_version("Gdk", "4.0")
        gi.require_version("Adw", "1")
        from gi.repository import Adw, Gdk, Gio, GLib, Gtk
    except (ImportError, ValueError) as exc:
        print(
            "GTK4 / Libadwaita bindings are required for the GUI.\n"
            "Install on Ubuntu: sudo apt install python3-gi gir1.2-gtk-4.0 gir1.2-adw-1\n"
            f"Details: {exc}",
            file=sys.stderr,
        )
        return 1

    class LightApp(Adw.Application):
        def __init__(self) -> None:
            super().__init__(application_id=APP_ID, flags=Gio.ApplicationFlags.DEFAULT_FLAGS)
            GLib.set_application_name(APP_NAME)
            GLib.set_prgname("anivia-km180-light")

        def do_startup(self) -> None:
            Adw.Application.do_startup(self)
            provider = Gtk.CssProvider()
            provider.load_from_string(APP_CSS)
            display = Gdk.Display.get_default()
            if display is not None:
                Gtk.StyleContext.add_provider_for_display(
                    display,
                    provider,
                    Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION,
                )
                theme = Gtk.IconTheme.get_for_display(display)
                for candidate in [
                    SCRIPT_DIR,
                    SCRIPT_DIR / "snap" / "gui",
                    Path("/usr/share/icons/hicolor/256x256/apps"),
                ]:
                    if candidate.exists():
                        theme.add_search_path(str(candidate))
                if IS_SNAP and os.environ.get("SNAP"):
                    for sub in ("usr/share/icons", "meta/gui"):
                        p = Path(os.environ["SNAP"]) / sub
                        if p.exists():
                            theme.add_search_path(str(p))

            quit_act = Gio.SimpleAction.new("quit", None)
            quit_act.connect("activate", lambda *_: self.quit())
            self.add_action(quit_act)

            self.set_accels_for_action("app.quit", ["<Control>q"])
            self.set_accels_for_action("win.toggle", ["<Control>t"])
            self.set_accels_for_action("win.refresh", ["<Control>r", "F5"])

        def do_activate(self) -> None:
            win = self.props.active_window
            if win is None:
                win = create_main_window(self, controller)
            win.present()

    app = LightApp()
    return app.run([])


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="anivia-km180-light",
        description="Turn on/off the keyboard backlight on an Anivia KM180 (via Scroll Lock LED, no sudo needed).",
    )
    parser.add_argument(
        "command",
        nargs="?",
        choices=[
            "on",
            "off",
            "toggle",
            "status",
            "watch",
            "gui",
            "autostart-on",
            "autostart-off",
            "install-extension",
            "uninstall-extension",
        ],
        default=None,
        help="Action to perform (default: 'gui' in graphical sessions, 'on' otherwise).",
    )
    parser.add_argument(
        "-d",
        "--device",
        help="Target specific keyboard by USB VID:PID (e.g. 1234:abcd or c0f4:07c0) or name substring.",
    )
    parser.add_argument(
        "-l",
        "--led",
        help="Target specific sysfs LED name (e.g. input28::scrolllock).",
    )
    parser.add_argument(
        "--all",
        action="store_true",
        help="Ignore saved keyboard selection and apply to all detected Scroll Lock LEDs.",
    )
    parser.add_argument(
        "--interval",
        type=float,
        default=0.5,
        help="Polling interval in seconds for 'watch' mode (default: 0.5).",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    controller = LogindController()

    cmd = args.command
    if cmd is None:
        cmd = "gui" if (os.environ.get("WAYLAND_DISPLAY") or os.environ.get("DISPLAY")) else "on"

    if cmd == "status":
        print_status(discover_keyboards())
        return 0
    if cmd in ("on", "off", "toggle"):
        return cmd_set_state(
            controller,
            cmd,
            device_filter=args.device,
            led_filter=args.led,
            use_saved_filter=not args.all,
        )
    if cmd == "watch":
        return cmd_watch(
            controller,
            device_filter=args.device,
            led_filter=args.led,
            interval=max(0.1, args.interval),
        )
    if cmd == "autostart-on":
        ok, msg = set_autostart(True, device_filter=args.device)
        if ok:
            cfg = load_config()
            cfg["autostart_enabled"] = True
            cfg["turn_on_startup"] = True
            save_config(cfg)
        print(msg)
        return 0 if ok else 1
    if cmd == "autostart-off":
        ok, msg = set_autostart(False)
        if ok:
            cfg = load_config()
            cfg["autostart_enabled"] = False
            cfg["turn_on_startup"] = False
            save_config(cfg)
        print(msg)
        return 0 if ok else 1
    if cmd == "install-extension":
        ok, msg = install_gnome_extension(force=True)
        print(msg)
        return 0 if ok else 1
    if cmd == "uninstall-extension":
        ok, msg = uninstall_gnome_extension()
        print(msg)
        return 0 if ok else 1
    if cmd == "gui":
        return run_gui(controller)

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
