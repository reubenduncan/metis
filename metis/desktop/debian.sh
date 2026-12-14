#!/usr/bin/env bash
set -euo pipefail
bundle=$(realpath "${1:?Pass the packaged Linux Metis directory}")
output=$(realpath -m "${2:?Pass the output .deb path}")
test -x "$bundle/Metis"
test -x "$bundle/chrome-sandbox"
test ! -e "$output"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage"/{DEBIAN,opt/metis,usr/bin,usr/share/applications}
cp -a "$bundle/." "$stage/opt/metis/"
# dpkg installs this distribution-owned Chromium sandbox helper as root.
chmod 4755 "$stage/opt/metis/chrome-sandbox"
ln -s /opt/metis/Metis "$stage/usr/bin/metis"
cat > "$stage/usr/share/applications/metis.desktop" <<'ENTRY'
[Desktop Entry]
Type=Application
Name=Metis
Comment=Manage a research library
Exec=/opt/metis/Metis -- %u
Terminal=false
Categories=Office;Education;
MimeType=x-scheme-handler/metis;
ENTRY
version=$(node -p 'require(process.argv[1]).version' "$bundle/resources/app/package.json")
arch=$(dpkg --print-architecture)
cat > "$stage/DEBIAN/control" <<CONTROL
Package: metis-reference-manager
Version: $version
Section: science
Priority: optional
Architecture: $arch
Maintainer: Metis contributors
Depends: libasound2t64 | libasound2, libatk-bridge2.0-0t64 | libatk-bridge2.0-0, libatspi2.0-0t64 | libatspi2.0-0, libgtk-3-0t64 | libgtk-3-0, libnss3, libgbm1, libx11-xcb1, libxss1, libdrm2, libxkbcommon0, libnuma1, libstdc++6, libssl3t64 | libssl3
Description: Local-first reference manager with a private MySQL library
 Metis provides reference capture, citation rendering and collaborative notes.
CONTROL
dpkg-deb --root-owner-group -Zgzip -z3 --build "$stage" "$output"
