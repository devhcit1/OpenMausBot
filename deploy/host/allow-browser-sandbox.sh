#!/bin/bash
# Lets the bots' Chrome start its sandbox on Ubuntu 23.10+ / 24.04, for the main service and every fleet workspace.
#
#   sudo bash deploy/host/allow-browser-sandbox.sh [--from /path/to/chrome-VERSION] [--dry-run] [--no-restart]
#
# Ubuntu's AppArmor blocks unprivileged user namespaces (kernel.apparmor_restrict_unprivileged_userns=1), so Chrome
# aborts with "No usable sandbox!". This exempts exactly one root-owned Chrome under /opt, the way Ubuntu's own
# profile for Google Chrome does, and points every service at it. It never turns the sandbox or the restriction off.
# https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md
#
# Run it again after a Chrome update: it moves the exemption to the new copy.
set -euo pipefail

BROWSER_HOME=/opt/openmausbot-browser
LINK=$BROWSER_HOME/chrome
PROFILE_NAME=openmausbot-chrome
PROFILE=/etc/apparmor.d/$PROFILE_NAME
UNITS=/etc/systemd/system
REGISTRY=/etc/openmausbot/fleet.json
HOMES=/var/lib/openmausbot
RESTRICTION=/proc/sys/kernel/apparmor_restrict_unprivileged_userns
FROM=""
DRY=0
RESTART=1

say() { printf '\n== %s\n' "$*"; }
die() { printf 'allow-browser-sandbox: %s\n' "$*" >&2; exit 1; }
run() { if [ "$DRY" = 1 ]; then printf '  would run: %s\n' "$*"; else "$@"; fi; }

write_file() {
  local path=$1 mode=$2 content
  content=$(cat)
  if [ -f "$path" ] && [ "$(cat "$path")" = "$content" ]; then echo "  unchanged: $path"; return 1; fi
  if [ "$DRY" = 1 ]; then printf '  would write %s:\n%s\n' "$path" "$content" | sed 's/^/    /'; return 0; fi
  install -d -m 0755 "$(dirname "$path")"
  printf '%s\n' "$content" > "$path.tmp"
  chmod "$mode" "$path.tmp"
  mv -f "$path.tmp" "$path"
  echo "  wrote $path"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --from) FROM="${2:?--from takes a chrome-VERSION folder or its chrome file}"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    --no-restart) RESTART=0; shift ;;
    -h|--help) sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
done

[ "$(uname -s)" = Linux ] || die "this is for the Linux server"
[ "$(id -u)" = 0 ] || die "needs root: run it with sudo"
command -v apparmor_parser >/dev/null || die "apparmor_parser is missing. Run: sudo apt-get install -y apparmor"

restricted=$(cat "$RESTRICTION" 2>/dev/null || echo 0)
if [ "$restricted" != 1 ]; then
  echo "note: $RESTRICTION is not 1, so AppArmor is not what blocks Chrome here; the profile is written anyway."
fi

newest_chrome() {
  local found
  found=$(find "$@" -maxdepth 4 -type f -name chrome -path '*/chrome-*/chrome' -perm -u+x 2>/dev/null \
    | awk -F/ '{ for (i = NF; i > 0; i--) if ($i ~ /^chrome-/) { print $i "\t" $0; break } }' \
    | sort -t "$(printf '\t')" -V -k1,1 | tail -1 | cut -f2)
  printf '%s' "$found"
}

say "the Chrome to exempt"
if [ -n "$FROM" ]; then
  [ -d "$FROM" ] && FROM="$FROM/chrome"
  [ -x "$FROM" ] || die "--from: no executable chrome at $FROM"
  source=$(readlink -f "$FROM")
elif [ -L "$LINK" ] && [ -x "$(readlink -f "$LINK")" ]; then
  source=$(readlink -f "$LINK")
else
  source=$(newest_chrome "$BROWSER_HOME")
  if [ -z "$source" ]; then
    roots=()
    for dir in "$HOMES"/*/.agent-browser/browsers /data/.agent-browser/browsers /home/*/.agent-browser/browsers; do
      [ -d "$dir" ] && roots+=("$dir")
    done
    [ ${#roots[@]} -gt 0 ] && source=$(newest_chrome "${roots[@]}")
  fi
  [ -n "$source" ] || die "found no downloaded Chrome. Let a bot try the browser once (it downloads Chrome), or install one: sudo HOME=$BROWSER_HOME agent-browser install --with-deps"
  source=$(readlink -f "$source")
fi
echo "  found $source"

chrome_dir=$(dirname "$source")
case "$chrome_dir" in
  "$BROWSER_HOME"/*) ;;
  *)
    target="$BROWSER_HOME/$(basename "$chrome_dir")"
    echo "  it sits where its service user can change it; copying to $target"
    run install -d -o root -g root -m 0755 "$BROWSER_HOME"
    run rm -rf "$target.tmp"
    run cp -R "$chrome_dir" "$target.tmp"
    run rm -rf "$target"
    run mv "$target.tmp" "$target"
    chrome_dir=$target
    ;;
esac
chrome="$chrome_dir/chrome"
run chown -R root:root "$chrome_dir"
run chmod -R go-w "$chrome_dir"

if [ "$DRY" = 0 ]; then
  [ -x "$chrome" ] || die "no executable at $chrome"
  # Security: a writable folder on the path would let a non-root user swap the exempted executable.
  at=$chrome_dir
  while [ "$at" != / ]; do
    [ "$(stat -c %u "$at")" = 0 ] || die "$at is not owned by root, so the exemption would not be safe"
    case "$(stat -c %A "$at")" in ?????w????|????????w?) die "$at is writable by others than root, so the exemption would not be safe" ;; esac
    at=$(dirname "$at")
  done
fi
case "$chrome" in
  *[[:space:]\*\?\[\]\{\}\"\'\\^]*) die "the path $chrome holds characters AppArmor would read as a pattern" ;;
  /opt/*) ;;
  *) die "the exemption is only for a root-owned path under /opt, not $chrome" ;;
esac

say "the AppArmor profile"
if write_file "$PROFILE" 0644 <<EOF
# Written for OpenMausBot: lets its Chrome use its sandbox.
abi <abi/4.0>,
include <tunables/global>

profile $PROFILE_NAME $chrome flags=(unconfined) {
  userns,

  include if exists <local/$PROFILE_NAME>
}
EOF
then :; fi
run apparmor_parser -r "$PROFILE"
run ln -sfn "$chrome" "$LINK"

say "the services"
services=()
dropins=()
if [ -f "$UNITS/openmausbot.service" ]; then
  if systemctl show -p Environment openmausbot.service 2>/dev/null | grep -q "AGENT_BROWSER_EXECUTABLE_PATH=$LINK"; then
    echo "  openmausbot.service already uses $LINK"
  else
    dropins+=("$UNITS/openmausbot.service.d/browser.conf")
  fi
  services+=(openmausbot.service)
fi
if [ -f "$REGISTRY" ]; then
  command -v node >/dev/null || die "node is needed to read $REGISTRY"
  while IFS= read -r slug; do
    [ -n "$slug" ] || continue
    dropins+=("$UNITS/openmausbot@$slug.service.d/browser.conf")
    services+=("openmausbot@$slug.service")
  done < <(node -e '
    const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    for (const [slug, w] of Object.entries(r.workspaces ?? {})) if (/^[a-z][a-z0-9-]{1,30}$/.test(slug) && w.status !== "retained") console.log(slug);
  ' "$REGISTRY")
else
  echo "  no fleet registry at $REGISTRY"
fi
[ ${#services[@]} -gt 0 ] || die "found no openmausbot service on this server"

changed=0
for file in "${dropins[@]}"; do
  if write_file "$file" 0644 <<EOF
[Service]
Environment=AGENT_BROWSER_EXECUTABLE_PATH=$LINK
EOF
  then changed=1; fi
done
[ "$changed" = 1 ] && run systemctl daemon-reload

say "a sandboxed launch, as an unprivileged user"
if [ "$DRY" = 1 ]; then
  echo "  skipped in a dry run"
else
  scratch=$(mktemp -d)
  chown nobody "$scratch"
  output=$(runuser -u nobody -- env HOME="$scratch" timeout 30 "$LINK" --headless=new --no-first-run --disable-gpu \
    --user-data-dir="$scratch/profile" --dump-dom about:blank 2>&1 || true)
  rm -rf "$scratch"
  if grep -q -e 'No usable sandbox' -e 'Failed to move to new namespace' <<<"$output"; then
    printf '%s\n' "$output" | tail -5 >&2
    die "Chrome still cannot start its sandbox; see: sudo journalctl -k --since -5m | grep -i apparmor"
  elif grep -q '<html' <<<"$output"; then
    echo "  Chrome started with its sandbox"
  else
    printf '%s\n' "$output" | tail -5
    echo "  warning: Chrome did not print a page; the sandbox error is gone, but check the lines above"
  fi
fi

say "restart"
for service in "${services[@]}"; do
  if [ "$RESTART" = 0 ]; then echo "  left running: $service"; continue; fi
  if systemctl is-active --quiet "$service"; then
    run systemctl restart "$service"
    echo "  restarted $service"
  else
    echo "  not running, left alone: $service"
  fi
done

echo
echo "Done. Chrome: $chrome"
echo "After a Chrome update, run this again so the exemption follows the new copy."
