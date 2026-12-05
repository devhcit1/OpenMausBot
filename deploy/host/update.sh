#!/bin/bash
# Updates a server set up with deploy/host/install.sh to the newest code of a branch, keeping every bit of data:
# the main server's /data, every fleet workspace's /var/lib/openmausbot/NAME, sign-ins, engines' logins, desktops.
#
#   sudo bash update.sh [--branch fleet-upstream] [--no-backup] [--backup-dir /var/backups/openmausbot] [--no-browser-fix]
#
# It reads the install's own settings (port, public URL, proxy, fleet domain) from the server, backs the data up with
# the services stopped, runs that branch's install.sh with those settings, then lets the bots' Chrome use its sandbox
# (allow-browser-sandbox.sh). Suspended workspaces stay suspended.
set -euo pipefail

CODE=/opt/openmausbot
BRANCH=fleet-upstream
SERVICE_HOME=/data
HOMES=/var/lib/openmausbot
REGISTRY=/etc/openmausbot/fleet.json
UNIT=/etc/systemd/system/openmausbot.service
BACKUP_ROOT=/var/backups/openmausbot
BACKUP=1
BROWSER_FIX=1

say() { printf '\n== %s\n' "$*"; }
die() { printf 'update: %s\n' "$*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --branch) BRANCH="${2:?}"; shift 2 ;;
    --no-backup) BACKUP=0; shift ;;
    --backup-dir) BACKUP_ROOT="${2:?}"; shift 2 ;;
    --no-browser-fix) BROWSER_FIX=0; shift ;;
    -h|--help) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
done

[ "$(id -u)" = 0 ] || die "run it as root: sudo bash $0"
[ -d "$CODE/.git" ] || die "no install at $CODE: this updates a server set up with deploy/host/install.sh"
[ -f "$UNIT" ] || die "no $UNIT: this updates a server set up with deploy/host/install.sh"

say "this server's settings"
exec_line=$(grep -m1 '^ExecStart=' "$UNIT")
PORT=$(sed -n 's/.* --port \([0-9]*\).*/\1/p' <<<"$exec_line")
PUBLIC_URL=$(sed -n 's/.* --public-url "\{0,1\}\([^" ]*\).*/\1/p' <<<"$exec_line")
[ -n "$PORT" ] || die "could not read --port from $UNIT"
[ -n "$PUBLIC_URL" ] || die "could not read --public-url from $UNIT"

FLEET_DOMAIN="" FLEET_PORT="" PROXY_IP=""
workspaces=()
if [ -f "$REGISTRY" ]; then
  IFS='|' read -r FLEET_DOMAIN PROXY_IP FLEET_PORT < <(node -e '
    const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    console.log([r.domain ?? "", r.edge?.proxy ?? "", r.edge?.port ?? ""].join("|"));
  ' "$REGISTRY")
  while IFS= read -r slug; do [ -n "$slug" ] && workspaces+=("$slug"); done < <(node -e '
    const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    for (const [slug, w] of Object.entries(r.workspaces ?? {})) if (w.status === "running" || w.status === "suspended") console.log(slug);
  ' "$REGISTRY")
fi
if [ -z "$PROXY_IP" ] && command -v ufw >/dev/null; then
  PROXY_IP=$(ufw status | awk -v p="$PORT/tcp" '$1 == p && $2 == "ALLOW" { print $NF; exit }')
  [ -z "$PROXY_IP" ] && PROXY_IP=$(ufw status | awk -v p="$PORT" '$1 == p && $2 == "ALLOW" { print $NF; exit }')
fi
[ -n "$PROXY_IP" ] || die "could not find the proxy's IP (not in $REGISTRY nor in ufw for port $PORT)"

args=(--public-url "$PUBLIC_URL" --proxy-ip "$PROXY_IP" --port "$PORT" --branch "$BRANCH")
[ -n "$FLEET_DOMAIN" ] && args+=(--fleet-domain "$FLEET_DOMAIN")
[ -n "$FLEET_PORT" ] && args+=(--fleet-port "$FLEET_PORT")
grep -q 'AGENT_BROWSER_EXECUTABLE_PATH' /etc/systemd/system/openmausbot.service.d/host.conf 2>/dev/null || args+=(--no-browser)
echo "  code:        $(git -C "$CODE" log -1 --format='%h %s') ($(git -C "$CODE" rev-parse --abbrev-ref HEAD))"
echo "  port:        $PORT"
echo "  public URL:  $PUBLIC_URL"
echo "  proxy IP:    $PROXY_IP"
echo "  fleet:       ${FLEET_DOMAIN:-none}${FLEET_PORT:+ on port $FLEET_PORT}${workspaces[0]:+ (${workspaces[*]})}"

say "the new code ($BRANCH)"
repo=$(git -C "$CODE" remote get-url origin)
git config --global --add safe.directory "$CODE"
git -C "$CODE" fetch -q origin "$BRANCH" || die "could not fetch $BRANCH from $repo"
echo "  will install: $(git -C "$CODE" log -1 --format='%h %ci %s' FETCH_HEAD)"
installer=$(mktemp)
git -C "$CODE" show FETCH_HEAD:deploy/host/install.sh > "$installer"
args+=(--repo "$repo")

running=()
for service in openmausbot.service "${workspaces[@]/#/openmausbot@}"; do
  service="${service%.service}.service"
  systemctl is-active --quiet "$service" && running+=("$service")
done

if [ "$BACKUP" = 1 ]; then
  say "backup"
  sources=()
  for dir in "$SERVICE_HOME/.openmausbot" "$HOMES"/*/.openmausbot /etc/openmausbot /etc/caddy/omb.d; do
    [ -e "$dir" ] && sources+=("$dir")
  done
  for unit in /etc/systemd/system/openmausbot*; do [ -e "$unit" ] && sources+=("$unit"); done
  need=$(du -sck "${sources[@]}" 2>/dev/null | tail -1 | cut -f1)
  mkdir -p "$BACKUP_ROOT"
  free=$(df -Pk "$BACKUP_ROOT" | awk 'NR == 2 { print $4 }')
  [ "$free" -gt $((need + need / 5 + 1048576)) ] \
    || die "not enough room in $BACKUP_ROOT for a backup of $((need / 1024)) MB (free: $((free / 1024)) MB); free some, pass --backup-dir on another disk, or --no-backup"
  archive="$BACKUP_ROOT/openmausbot-$(date +%Y%m%d-%H%M%S).tar.gz"
  restart_stopped() { [ ${#running[@]} -gt 0 ] && systemctl start "${running[@]}" || true; }
  trap restart_stopped EXIT
  # A copy of a live SQLite database can be torn: the services stop for the copy.
  [ ${#running[@]} -gt 0 ] && systemctl stop "${running[@]}"
  echo "  stopped ${#running[@]} service(s); copying $((need / 1024)) MB"
  tar -czf "$archive" --warning=no-file-changed --exclude='*/.openmausbot/tmp' "${sources[@]}"
  chmod 600 "$archive"
  echo "  saved $archive ($(du -h "$archive" | cut -f1))"
fi

say "install ($BRANCH)"
bash "$installer" "${args[@]}"
trap - EXIT
rm -f "$installer"

if [ "$BROWSER_FIX" = 1 ] && [ -f "$CODE/deploy/host/allow-browser-sandbox.sh" ]; then
  say "the bots' browser sandbox"
  bash "$CODE/deploy/host/allow-browser-sandbox.sh" || echo "warning: the browser fix did not finish (above); the update itself is done"
fi

say "check"
failed=0
for service in "${running[@]}"; do
  if systemctl is-active --quiet "$service"; then echo "  running: $service"; else echo "  NOT RUNNING: $service (journalctl -u $service -n 50)"; failed=1; fi
done
curl -sf "http://127.0.0.1:$PORT/api/health" | grep -q openmausbot && echo "  main server answers on port $PORT" || { echo "  main server does not answer on port $PORT"; failed=1; }
echo "  code: $(git -C "$CODE" log -1 --format='%h %s')"
if [ "$BACKUP" = 1 ]; then
  echo
  echo "Backup: $archive"
  echo "  restore: sudo systemctl stop openmausbot 'openmausbot@*' && sudo tar -xzf $archive -C / && sudo systemctl start openmausbot"
fi
exit "$failed"
