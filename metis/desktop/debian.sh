#!/usr/bin/env bash
set -euo pipefail
umask 022
bundle=$(realpath "${1:?Pass the packaged Linux Metis directory}")
output=$(realpath -m "${2:?Pass the output .deb path}")
test -x "$bundle/Metis"
test -x "$bundle/chrome-sandbox"
test ! -e "$output"
script_dir=$(dirname "$(realpath -- "${BASH_SOURCE[0]}")")
arch=$(node "$script_dir/linux-package.mjs" "$bundle")
work=$(mktemp -d)
stage="$work/payload"
archive_dir=
trap 'rm -rf -- "$work"; if [[ -n $archive_dir ]]; then rm -rf -- "$archive_dir"; fi' EXIT
archive_dir=$(mktemp -d "$(dirname "$output")/.metis-deb.XXXXXX")
mkdir -p "$stage"/{DEBIAN,opt/metis,usr/bin,usr/share/applications}
cp -a "$bundle/." "$stage/opt/metis/"
# Electron and MySQL staging can be private. Installed files belong to root and run as the user.
chmod -R a+rX,go-w,a-s,a-t "$stage/opt/metis"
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
cat > "$stage/DEBIAN/postinst" <<'POSTINST'
#!/bin/sh
set -e
# dpkg can preserve directory modes from an already installed version.
if [ "${1:-}" = configure ] && [ -n "${2:-}" ]; then
  find /opt/metis -type d ! -perm -0555 -exec sh -ec '
    for directory do
      if dpkg-statoverride --list "$directory" >/dev/null; then continue; fi
      if dpkg-query --search -- "$directory" | grep -Fqx -- "metis-reference-manager: $directory"; then
        chmod a+rx,go-w -- "$directory"
      fi
    done
  ' sh {} +
fi
POSTINST
chmod 755 "$stage/DEBIAN/postinst"
archive="$archive_dir/Metis.deb"
dpkg-deb --root-owner-group -Zgzip -z3 --build "$stage" "$archive"
mv --no-clobber -T -- "$archive" "$output"
if [[ -e $archive ]]; then
  echo "A package already exists at $output" >&2
  exit 1
fi
printf '%s\n' "$output"
