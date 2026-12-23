#!/bin/bash
set -e

UUID="anivia-km180-light@grouvya.dev"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
EXT_SRC="$SCRIPT_DIR/$UUID"
INSTALL_DIR="$HOME/.local/share/gnome-shell/extensions/$UUID"
ZIP_OUT="$SCRIPT_DIR/${UUID}.shell-extension.zip"

echo "Compiling GSettings schema..."
glib-compile-schemas "$EXT_SRC/schemas"

echo "Installing extension to $INSTALL_DIR..."
rm -rf "$INSTALL_DIR"
mkdir -p "$(dirname "$INSTALL_DIR")"
cp -r "$EXT_SRC" "$INSTALL_DIR"
find "$INSTALL_DIR" -type d -exec chmod 755 {} +
find "$INSTALL_DIR" -type f -exec chmod 644 {} +

echo "Packing extension ZIP bundle..."
rm -f "$ZIP_OUT"
(
    cd "$INSTALL_DIR"
    zip -r "$ZIP_OUT" metadata.json extension.js prefs.js shared.js icons/ schemas/ -x '*/.*'
)

echo "Done!"
echo "Installed: $INSTALL_DIR"
echo "ZIP bundle: $ZIP_OUT"
echo "Enable with: gnome-extensions enable $UUID"
