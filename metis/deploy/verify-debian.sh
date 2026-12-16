#!/usr/bin/env bash
set -euo pipefail

if (( EUID == 0 )); then
  echo "Run the Debian installer checks as a regular user on a disposable host with sudo." >&2
  exit 1
fi
archive=$(realpath -e -- "${1:?Pass the candidate Metis .deb}")
: "${DATABASE_URL:?Set DATABASE_URL to a disposable database for the hosted desktop tests}"
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

arch=$(dpkg --print-architecture)
node_arch=$(node -p '({x64: "amd64", arm64: "arm64"})[process.arch] ?? "unsupported"')
if [[ "$arch" != "$node_arch" || $(dpkg-deb --field "$archive" Architecture) != "$arch" ]]; then
  echo "Use a Metis package and a Node runtime that match the host's Debian architecture." >&2
  exit 1
fi
version=$(node -p 'require("./package.json").version')
if [[ $(dpkg-deb --field "$archive" Package) != metis-reference-manager || $(dpkg-deb --field "$archive" Version) != "$version" ]]; then
  echo "Use a Metis package built from this checkout." >&2
  exit 1
fi

# The reference-link test launches the installed desktop entry through gio.
sudo apt-get install -y libglib2.0-bin "$archive"
installed=$(dpkg-query --showformat='${Architecture} ${Version}' --show metis-reference-manager)
test "$installed" = "$arch $version"

# Reproduce the directory modes retained by installations made with early packages.
sudo chmod 700 /opt/metis /opt/metis/resources/mysql
sudo dpkg --install "$archive"
test -x /opt/metis/Metis
test -x /opt/metis/resources/mysql/sbin/mysqld

credential_fixture=$(mktemp -d)
trap 'rm -rf -- "$credential_fixture"' EXIT
mkdir -m 700 "$credential_fixture/data" "$credential_fixture/runtime"
export XDG_DATA_HOME="$credential_fixture/data" XDG_RUNTIME_DIR="$credential_fixture/runtime" XDG_CURRENT_DESKTOP=GNOME
export METIS_PACKAGED_APP=/opt/metis/Metis METIS_TEST_DESKTOP_ENTRY=/usr/share/applications/metis.desktop
export METIS_TEST_PROTECTED_CREDENTIALS=1
dbus-run-session -- bash -ec '
  printf %s metis-test-only | gnome-keyring-daemon --unlock --components=secrets
  xvfb-run -a node --test --test-concurrency=1 desktop/window.test.mjs desktop/hosted-window.test.mjs
'
