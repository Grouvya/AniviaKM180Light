#!/bin/bash
set -e

APP_NAME="anivia-km180-light"
VERSION="1.3.1"
EXT_UUID="anivia-km180-light@grouvya.dev"
EXT_SRC="gnome-extension/$EXT_UUID"
APP_DIR="AppDir"
DEB_DIR=$(mktemp -d)
trap 'rm -rf "$DEB_DIR"' EXIT

ICON_PNG="icon.png"
ICON_SVG="icon.svg"
DESKTOP_FILE="snap/gui/anivia-km180-light.desktop"

for required in km180_light.py "$ICON_PNG" "$ICON_SVG" "$DESKTOP_FILE" "$EXT_SRC/metadata.json" "$EXT_SRC/extension.js"; do
    if [ ! -f "$required" ]; then
        echo "Error: missing required asset '$required'" >&2
        exit 1
    fi
done

echo "Starting build process for $APP_NAME v$VERSION (GTK4 + Libadwaita + GNOME Extension)..."

# Compile GNOME extension GSettings schema before packaging
if command -v glib-compile-schemas >/dev/null 2>&1; then
    glib-compile-schemas "$EXT_SRC/schemas"
fi

rm -rf "$APP_DIR"

# 1. Prepare AppDir structure
echo "Preparing AppDir structure..."
mkdir -p "$APP_DIR/usr/bin"
mkdir -p "$APP_DIR/usr/lib/$APP_NAME"
mkdir -p "$APP_DIR/usr/share/applications"
mkdir -p "$APP_DIR/usr/share/icons/hicolor/256x256/apps"
mkdir -p "$APP_DIR/usr/share/icons/hicolor/scalable/apps"
mkdir -p "$APP_DIR/usr/share/$APP_NAME/gnome-extension"

cp km180_light.py "$APP_DIR/usr/lib/$APP_NAME/"
cp "$ICON_PNG" "$APP_DIR/usr/lib/$APP_NAME/"
cp "$ICON_SVG" "$APP_DIR/usr/lib/$APP_NAME/"
cp -r "$EXT_SRC" "$APP_DIR/usr/share/$APP_NAME/gnome-extension/"
chmod 755 "$APP_DIR/usr/lib/$APP_NAME/km180_light.py"

cat <<'EOF' > "$APP_DIR/usr/bin/anivia-km180-light"
#!/bin/sh
exec python3 /usr/lib/anivia-km180-light/km180_light.py "$@"
EOF
chmod 755 "$APP_DIR/usr/bin/anivia-km180-light"

cp "$DESKTOP_FILE" "$APP_DIR/usr/share/applications/$APP_NAME.desktop"
cp "$ICON_PNG" "$APP_DIR/usr/share/icons/hicolor/256x256/apps/$APP_NAME.png"
cp "$ICON_SVG" "$APP_DIR/usr/share/icons/hicolor/scalable/apps/$APP_NAME.svg"
cp "$ICON_PNG" "$APP_DIR/.DirIcon"
ln -sf "usr/share/icons/hicolor/256x256/apps/$APP_NAME.png" "$APP_DIR/$APP_NAME.png"
ln -sf "usr/share/applications/$APP_NAME.desktop" "$APP_DIR/"

cat <<'EOF' > "$APP_DIR/AppRun"
#!/bin/sh
SELF=$(readlink -f "$0")
HERE=$(dirname "$SELF")
exec python3 "$HERE/usr/lib/anivia-km180-light/km180_light.py" "$@"
EOF
chmod 755 "$APP_DIR/AppRun"

# 2. Prepare DEB Package (architecture-independent native Python + GTK4 + GNOME Extension)
echo "Preparing .deb package structure..."
mkdir -p "$DEB_DIR/DEBIAN"
mkdir -p "$DEB_DIR/usr/bin"
mkdir -p "$DEB_DIR/usr/lib/$APP_NAME"
mkdir -p "$DEB_DIR/usr/share/applications"
mkdir -p "$DEB_DIR/usr/share/icons/hicolor/256x256/apps"
mkdir -p "$DEB_DIR/usr/share/icons/hicolor/scalable/apps"
mkdir -p "$DEB_DIR/usr/share/$APP_NAME/gnome-extension"

cat <<EOF > "$DEB_DIR/DEBIAN/control"
Package: $APP_NAME
Version: $VERSION
Section: utils
Priority: optional
Architecture: all
Maintainer: Grouvya <grouvya@gmail.com>
Homepage: https://github.com/Grouvya/AniviaKM180Light
Depends: python3 (>= 3.10), python3-gi, gir1.2-gtk-4.0, gir1.2-adw-1
Description: Anivia KM180 keyboard backlight controller for Linux
 Native GTK4 and Libadwaita GUI, CLI utility, and GNOME Shell extension
 to turn on and keep on the keyboard backlight on the Anivia KM180 (and
 similar Scroll Lock–backlit USB keyboards) under Wayland and X11 without
 root privileges. Automatically installs and enables the GNOME Shell
 extension when GNOME is detected.
EOF

cp km180_light.py "$DEB_DIR/usr/lib/$APP_NAME/"
cp "$ICON_PNG" "$DEB_DIR/usr/lib/$APP_NAME/"
cp "$ICON_SVG" "$DEB_DIR/usr/lib/$APP_NAME/"
chmod 755 "$DEB_DIR/usr/lib/$APP_NAME/km180_light.py"

cat <<'EOF' > "$DEB_DIR/usr/bin/anivia-km180-light"
#!/bin/sh
exec python3 /usr/lib/anivia-km180-light/km180_light.py "$@"
EOF
chmod 755 "$DEB_DIR/usr/bin/anivia-km180-light"

cp "$DESKTOP_FILE" "$DEB_DIR/usr/share/applications/$APP_NAME.desktop"
cp "$ICON_PNG" "$DEB_DIR/usr/share/icons/hicolor/256x256/apps/$APP_NAME.png"
cp "$ICON_SVG" "$DEB_DIR/usr/share/icons/hicolor/scalable/apps/$APP_NAME.svg"
cp -r "$EXT_SRC" "$DEB_DIR/usr/share/$APP_NAME/gnome-extension/"

cat <<'EOF' > "$DEB_DIR/DEBIAN/postinst"
#!/bin/sh
set -e

EXT_UUID="anivia-km180-light@grouvya.dev"
EXT_BUNDLE="/usr/share/anivia-km180-light/gnome-extension/$EXT_UUID"
EXT_SYSTEM_DIR="/usr/share/gnome-shell/extensions/$EXT_UUID"

if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database -q /usr/share/applications || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
    gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true
fi

# Detect GNOME Shell and install/enable the extension automatically if available
if [ -d "$EXT_BUNDLE" ] && { command -v gnome-shell >/dev/null 2>&1 || [ -d /usr/share/gnome-shell ]; }; then
    echo "GNOME Shell detected — installing $EXT_UUID extension..."
    mkdir -p /usr/share/gnome-shell/extensions
    rm -rf "$EXT_SYSTEM_DIR"
    cp -r "$EXT_BUNDLE" "$EXT_SYSTEM_DIR"
    find "$EXT_SYSTEM_DIR" -type d -exec chmod 755 {} +
    find "$EXT_SYSTEM_DIR" -type f -exec chmod 644 {} +

    if [ -d "$EXT_SYSTEM_DIR/schemas" ] && [ ! -f "$EXT_SYSTEM_DIR/schemas/gschemas.compiled" ]; then
        if command -v glib-compile-schemas >/dev/null 2>&1; then
            glib-compile-schemas "$EXT_SYSTEM_DIR/schemas" || true
        fi
    fi

    # Enable the extension for the installing desktop user
    REAL_USER="${SUDO_USER:-}"
    if [ -z "$REAL_USER" ] || [ "$REAL_USER" = "root" ]; then
        REAL_USER=$(awk -F: '$3 >= 1000 && $3 != 65534 {print $1; exit}' /etc/passwd || true)
    fi

    if [ -n "$REAL_USER" ] && [ "$REAL_USER" != "root" ]; then
        USER_UID=$(id -u "$REAL_USER" 2>/dev/null || true)
        USER_HOME=$(getent passwd "$REAL_USER" | cut -d: -f6 || true)

        # Remove older user-level copy so it does not shadow the newer system-wide .deb copy
        if [ -n "$USER_HOME" ] && [ -d "$USER_HOME/.local/share/gnome-shell/extensions/$EXT_UUID" ]; then
            rm -rf "$USER_HOME/.local/share/gnome-shell/extensions/$EXT_UUID" || true
        fi

        if [ -n "$USER_UID" ] && [ -S "/run/user/$USER_UID/bus" ]; then
            USER_DBUS="unix:path=/run/user/$USER_UID/bus"
            if command -v gnome-extensions >/dev/null 2>&1; then
                su -s /bin/sh "$REAL_USER" -c "DBUS_SESSION_BUS_ADDRESS='$USER_DBUS' gnome-extensions enable '$EXT_UUID'" 2>/dev/null || true
            fi
            if command -v gsettings >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1; then
                su -s /bin/sh "$REAL_USER" -c "DBUS_SESSION_BUS_ADDRESS='$USER_DBUS' python3 -c \"
import ast, subprocess
uuid = '$EXT_UUID'
out = subprocess.check_output(['gsettings', 'get', 'org.gnome.shell', 'enabled-extensions'], text=True).strip()
exts = ast.literal_eval(out)
if uuid not in exts:
    exts.append(uuid)
    subprocess.check_call(['gsettings', 'set', 'org.gnome.shell', 'enabled-extensions', str(exts)])
\"" 2>/dev/null || true
            fi
        fi
        echo "GNOME Shell extension installed and enabled for $REAL_USER (log out and back in once on Wayland if newly added)."
    fi
else
    echo "GNOME Shell not detected — skipping GNOME extension installation."
fi

exit 0
EOF
chmod 755 "$DEB_DIR/DEBIAN/postinst"

cat <<'EOF' > "$DEB_DIR/DEBIAN/prerm"
#!/bin/sh
set -e

EXT_UUID="anivia-km180-light@grouvya.dev"
EXT_SYSTEM_DIR="/usr/share/gnome-shell/extensions/$EXT_UUID"

if [ "$1" = "remove" ] || [ "$1" = "purge" ]; then
    REAL_USER="${SUDO_USER:-}"
    if [ -z "$REAL_USER" ] || [ "$REAL_USER" = "root" ]; then
        REAL_USER=$(awk -F: '$3 >= 1000 && $3 != 65534 {print $1; exit}' /etc/passwd || true)
    fi
    if [ -n "$REAL_USER" ] && [ "$REAL_USER" != "root" ]; then
        USER_UID=$(id -u "$REAL_USER" 2>/dev/null || true)
        if [ -n "$USER_UID" ] && [ -S "/run/user/$USER_UID/bus" ] && command -v gnome-extensions >/dev/null 2>&1; then
            su -s /bin/sh "$REAL_USER" -c "DBUS_SESSION_BUS_ADDRESS='unix:path=/run/user/$USER_UID/bus' gnome-extensions disable '$EXT_UUID'" 2>/dev/null || true
        fi
    fi
    rm -rf "$EXT_SYSTEM_DIR" || true
fi

exit 0
EOF
chmod 755 "$DEB_DIR/DEBIAN/prerm"

cat <<'EOF' > "$DEB_DIR/DEBIAN/postrm"
#!/bin/sh
set -e
if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database -q /usr/share/applications || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
    gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true
fi
exit 0
EOF
chmod 755 "$DEB_DIR/DEBIAN/postrm"

chmod 755 "$DEB_DIR" "$DEB_DIR/DEBIAN" "$DEB_DIR/DEBIAN/postinst" "$DEB_DIR/DEBIAN/prerm" "$DEB_DIR/DEBIAN/postrm"
chmod 644 "$DEB_DIR/DEBIAN/control"
find "$DEB_DIR/usr" -type d -exec chmod 755 {} +
find "$DEB_DIR/usr" -type f \( -name '*.png' -o -name '*.svg' -o -name '*.desktop' -o -name '*.js' -o -name '*.json' -o -name '*.xml' -o -name '*.compiled' \) -exec chmod 644 {} +

echo "Building .deb package..."
dpkg-deb --root-owner-group --build "$DEB_DIR" "${APP_NAME}_${VERSION}_all.deb"

echo "Build complete!"
echo "DEB: ${APP_NAME}_${VERSION}_all.deb"
echo "AppDir ready in $APP_DIR"
