#!/usr/bin/env bash
# Installs the desktop package in a fresh Ubuntu container and opens its desktop entry.
set -euo pipefail

cd /package
packages=(./*.deb)
test "${#packages[@]}" -eq 1

# Stage the installer on the guest filesystem before APT reads it.
staging=$(mktemp -d)
package="$staging/${packages[0]##*/}"
trap 'rm -f -- "$package"; rmdir -- "$staging"' EXIT
chmod 0755 "$staging"
install -m 0644 "${packages[0]}" "$package"
cd "$staging"
sha256sum -c /package/SHA256SUMS

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq "$package" libgtk-3-bin dbus-x11 xvfb xauth xdotool

package_name=$(dpkg-deb -f "$package" Package)
while IFS= read -r installed; do
  case "$installed" in
    */providers/claude-bridge.mjs) bridge="$installed" ;;
    /usr/share/applications/*.desktop) desktop="$installed" ;;
  esac
done < <(dpkg-query -L "$package_name")
test -s "${bridge:?The Claude bridge resource is missing}"
test -s "${desktop:?The desktop entry is missing}"

for executable in node claude codex opencode pi; do
  if command -v "$executable" >/dev/null; then
    echo "Unexpected runtime or Agent CLI in the smoke environment: $executable" >&2
    exit 1
  fi
done

useradd --create-home --shell /bin/bash doot-smoke
entry=$(basename "$desktop" .desktop)
runuser -u doot-smoke -- xvfb-run -a dbus-run-session -- bash -euo pipefail -c '
  gtk-launch "$1"
  database="$HOME/.local/share/win.buktal.doot/agent.sqlite3"
  for attempt in {1..40}; do
    if test -s "$database" && xdotool search --onlyvisible --name "^Doot$" >/dev/null; then
      echo "Doot opened from its desktop entry and created the local database."
      exit 0
    fi
    sleep 0.5
  done
  echo "Doot did not open a window and create its database within 20 seconds." >&2
  exit 1
' -- "$entry"
