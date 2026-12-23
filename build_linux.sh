#!/bin/bash
set -e

APP_NAME="anivia-km180-light"
VERSION="1.1.0"
APP_DIR="AppDir"
DEB_DIR=$(mktemp -d)
trap 'rm -rf "$DEB_DIR"' EXIT

ICON_PNG="icon.png"
ICON_SVG="icon.svg"
DESKTOP_FILE="snap/gui/anivia-km180-light.desktop"

for required in km180_light.py "$ICON_PNG" "$ICON_SVG" "$DESKTOP_FILE"; do
    if [ ! -f "$required" ]; then
        echo "Error: missing required asset '$required'" >&2
        exit 1
    fi
done

echo "Starting build process for $APP_NAME v$VERSION (GTK4 + Libadwaita)..."

rm -rf "$APP_DIR"

# 1. Prepare AppDir structure
echo "Preparing AppDir structure..."
mkdir -p "$APP_DIR/usr/bin"
mkdir -p "$APP_DIR/usr/lib/$APP_NAME"
mkdir -p "$APP_DIR/usr/share/applications"
mkdir -p "$APP_DIR/usr/share/icons/hicolor/256x256/apps"
mkdir -p "$APP_DIR/usr/share/icons/hicolor/scalable/apps"

cp km180_light.py "$APP_DIR/usr/lib/$APP_NAME/"
cp "$ICON_PNG" "$APP_DIR/usr/lib/$APP_NAME/"
cp "$ICON_SVG" "$APP_DIR/usr/lib/$APP_NAME/"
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

# 2. Prepare DEB Package (architecture-independent native Python + GTK4)
echo "Preparing .deb package structure..."
mkdir -p "$DEB_DIR/DEBIAN"
mkdir -p "$DEB_DIR/usr/bin"
mkdir -p "$DEB_DIR/usr/lib/$APP_NAME"
mkdir -p "$DEB_DIR/usr/share/applications"
mkdir -p "$DEB_DIR/usr/share/icons/hicolor/256x256/apps"
mkdir -p "$DEB_DIR/usr/share/icons/hicolor/scalable/apps"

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
 Native GTK4 and Libadwaita GUI and CLI utility to turn on and keep on the
 keyboard backlight on the Anivia KM180 (and similar Scroll Lock–backlit
 USB keyboards) under Wayland and X11 without root privileges.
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

cat <<'EOF' > "$DEB_DIR/DEBIAN/postinst"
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
chmod 755 "$DEB_DIR/DEBIAN/postinst"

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

chmod 755 "$DEB_DIR" "$DEB_DIR/DEBIAN" "$DEB_DIR/DEBIAN/postinst" "$DEB_DIR/DEBIAN/postrm"
chmod 644 "$DEB_DIR/DEBIAN/control"
find "$DEB_DIR/usr" -type d -exec chmod 755 {} +
find "$DEB_DIR/usr" -type f \( -name '*.png' -o -name '*.svg' -o -name '*.desktop' \) -exec chmod 644 {} +

echo "Building .deb package..."
dpkg-deb --root-owner-group --build "$DEB_DIR" "${APP_NAME}_${VERSION}_all.deb"

echo "Build complete!"
echo "DEB: ${APP_NAME}_${VERSION}_all.deb"
echo "AppDir ready in $APP_DIR"
