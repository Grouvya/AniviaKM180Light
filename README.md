<p align="center">
  <img src="screenshots/snapcraft-banner.png" alt="Anivia KM180 Light Banner" width="100%" />
</p>

<h1 align="center">Anivia KM180 Light</h1>

<p align="center">
  A modern, native Linux GUI &amp; CLI application to turn on and keep on the keyboard backlight for the <strong>Anivia KM180</strong> (and other Scroll Lock–backlit USB keyboards).<br />
  Built with <strong>Python, GTK4, and Libadwaita</strong> for <strong>Wayland &amp; X11</strong> — with <strong>zero <code>sudo</code> required</strong>.
</p>

<p align="center">
  <a href="https://snapcraft.io/anivia-km180-light"><img src="https://snapcraft.io/anivia-km180-light/badge.svg" alt="Get it from the Snap Store" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/UI-GTK4%20%2B%20Libadwaita-4a86cf.svg" alt="GTK4 + Libadwaita" />
  <img src="https://img.shields.io/badge/Python-3.10%2B-3776ab.svg" alt="Python 3.10+" />
</p>

---

## Screenshots

| Dark Mode (Backlight ON) | Light Mode (Backlight ON) | Dark Mode (Backlight OFF) |
| :---: | :---: | :---: |
| ![Dark Mode ON](screenshots/01-main-dark-on.png) | ![Light Mode ON](screenshots/02-main-light-on.png) | ![Dark Mode OFF](screenshots/03-main-dark-off.png) |

---

## Why This Exists

Budget RGB/rainbow backlit USB keyboards like the **Anivia KM180** wire their hardware backlight power directly to the USB HID **Scroll Lock** LED. On modern Linux desktops—especially Ubuntu/GNOME on **Wayland**—two things break out of the box:
1. Pressing the physical `Scroll Lock` key does not toggle the LED state.
2. Pressing `Caps Lock` or `Num Lock` causes the compositor to resync LEDs and turn the backlight right back **off**.

**Anivia KM180 Light** solves both cleanly using `systemd-logind`'s `org.freedesktop.login1.Session.SetBrightness` D-Bus interface (no root password or `sudo` needed) plus an optional lightweight **Wayland Guard** service that automatically restores the backlight whenever Caps Lock, Num Lock, or USB hotplugging resets it.

---

## Features

- **Native GTK4 + Libadwaita Interface**: Crisp Wayland/HiDPI scaling, automatic Light & Dark themes, glowing RGB hero card, and non-blocking toast notifications.
- **No `sudo` Required**: Controls `/sys/class/leds/*::scrolllock` natively through `systemd-logind` D-Bus (with `busctl`, direct `sysfs`, and `xset` fallbacks).
- **Wayland Background Guard**: One-click `systemd --user` service (`anivia-km180-light.service`) keeps your keyboard lit even after closing the app, surviving Caps Lock, Num Lock, and USB replugs.
- **Login Autostart**: One-click XDG autostart toggle to light up your keyboard automatically when you sign in.
- **Per-Keyboard Discovery & Selection**: Lists all connected USB keyboards with their USB `VID:PID`, sysfs LED name, live `ON`/`OFF` badge, and individual toggle switches so you can test and select your exact KM180.
- **Full CLI Support**: Scriptable commands (`on`, `off`, `toggle`, `status`, `watch`) for keybindings and automation.

---

## Installation

### Method 1: Debian / Ubuntu `.deb` Package (Recommended)
Download the latest `anivia-km180-light_1.3.1_all.deb` from the [Releases](https://github.com/Grouvya/AniviaKM180Light/releases) page and install it:
```bash
sudo apt install ./anivia-km180-light_1.3.1_all.deb
```
The `.deb` installer **automatically detects GNOME Shell**—if GNOME is available, it installs and enables the **Anivia KM180 Light** GNOME Shell extension system-wide automatically (and cleanly removes it on uninstall).

### Method 2: Snap Store
```bash
sudo snap install anivia-km180-light
```

Connect the hardware, session, autostart, and GNOME extension interfaces:
```bash
sudo snap connect anivia-km180-light:hardware-observe
sudo snap connect anivia-km180-light:login-session-observe
sudo snap connect anivia-km180-light:login-session-control
sudo snap connect anivia-km180-light:dot-config-autostart
sudo snap connect anivia-km180-light:dot-local-share-gnome-shell-extensions
```
When launched on a GNOME desktop (or by running `anivia-km180-light install-extension`), the Snap automatically detects GNOME and installs the bundled extension into `~/.local/share/gnome-shell/extensions/`.

### Method 3: Run from Source
Install GTK4 & Libadwaita Python bindings:
```bash
# Ubuntu / Debian
sudo apt install python3-gi gir1.2-gtk-4.0 gir1.2-adw-1

# Fedora
sudo dnf install python3-gobject gtk4 libadwaita

# Arch Linux
sudo pacman -S python-gobject gtk4 libadwaita
```

Clone and launch:
```bash
git clone https://github.com/Grouvya/AniviaKM180Light.git
cd AniviaKM180Light
chmod +x km180_light.py
./km180_light.py
```

### Method 4: GNOME Shell Extension (GNOME 45 – 50)
Full feature parity with the desktop app directly inside **GNOME Quick Settings**, the top panel, and Extension Preferences—with **real-time bidirectional settings sync** (`~/.config/anivia-km180-light/config.json` + GSettings):
- Master **Turn All On / Off** & one-click Quick Settings pill (plus middle-click top-bar toggle)
- **Wayland Guard**, **Background systemd service**, **Login Autostart**, **Guard Check Interval (ms)**, and **Top Bar Icon Visibility**
- Per-keyboard inclusion checkboxes + live individual ON/OFF test switches + **Refresh Keyboards**

```bash
# Install from source
./gnome-extension/install_extension.sh
gnome-extensions enable anivia-km180-light@grouvya.dev

# Or install the prebuilt ZIP from GitHub Releases
gnome-extensions install --force anivia-km180-light@grouvya.dev.shell-extension.zip
gnome-extensions enable anivia-km180-light@grouvya.dev
```
*(On Wayland, log out and log back in once after first install so GNOME Shell loads the new extension.)*

### Method 5: Build Packages Locally
```bash
# Build .deb package
./build_linux.sh
sudo apt install ./anivia-km180-light_1.3.1_all.deb

# Build .snap package
snapcraft pack
sudo snap install --dangerous ./anivia-km180-light_1.3.1_amd64.snap
```

---

## CLI Usage

```bash
anivia-km180-light                   # Open the GTK4 GUI
anivia-km180-light on                # Turn keyboard backlight ON
anivia-km180-light off               # Turn keyboard backlight OFF
anivia-km180-light toggle            # Toggle keyboard backlight
anivia-km180-light status            # List detected USB keyboards & LED states
anivia-km180-light watch             # Continuously keep backlight ON (Wayland guard)
anivia-km180-light --device 1234:abcd on  # Target a specific USB VID:PID
anivia-km180-light autostart-on      # Enable login autostart
anivia-km180-light autostart-off     # Disable login autostart
anivia-km180-light install-extension # Detect GNOME & install/update extension
anivia-km180-light uninstall-extension # Remove user GNOME extension
```

---

## Keyboard Shortcuts (GUI)

| Shortcut | Action |
| :--- | :--- |
| `Ctrl+T` | Toggle keyboard backlight ON / OFF |
| `Ctrl+R` / `F5` | Refresh connected USB keyboards |
| `Ctrl+Q` | Quit |

---

## Project Structure

```text
AniviaKM180Light/
├── km180_light.py                   # Executable GTK4/Libadwaita GUI & CLI
├── icon.svg                         # Vector application icon
├── icon.png                         # 256×256 PNG icon
├── anivia-km180-light.desktop       # Desktop launcher
├── build_linux.sh                   # .deb and AppDir packaging script
├── gnome-extension/
│   ├── anivia-km180-light@grouvya.dev/  # GNOME Shell 45–50 Quick Settings extension
│   └── install_extension.sh             # Schema compiler, installer & EGO ZIP packager
├── snap/
│   ├── snapcraft.yaml               # Snapcraft (core24 + gnome extension) recipe
│   └── gui/                         # Snap desktop entry & 256×256 PNG icon
├── screenshots/                     # App screenshots & Snap Store banner
├── LICENSE                          # MIT License
└── README.md
```

---

## Privacy Policy

**Anivia KM180 Light** runs 100% locally on your machine:
- **No Data Collection**: Zero telemetry, analytics, or tracking.
- **No Network Access**: Only interacts with local `/sys/class/leds` entries, `systemd-logind` D-Bus, and your user config (`~/.config/anivia-km180-light/`).
- **Open Source**: Licensed under the [MIT License](LICENSE).

---

## Support

If you find Anivia KM180 Light useful, consider supporting the creator:

**[☕ Support on Revolut](https://revolut.me/grouvya)**

---

<p align="center">Created with ❤️ by <strong>Grouvya</strong></p>
