#!/usr/bin/env bash
set -Eeuo pipefail

# Initial, internal-only deployment for the published deployment branch.
# This script deliberately does not install Nginx or open a cloud security group.

readonly APP_ROOT=/opt/shelterplan
readonly DATA_ROOT=/var/lib/shelterplan
readonly ENV_DIR=/etc/shelterplan
readonly UNIT_DIR=/etc/systemd/system
readonly BRANCH=deployment/agentarts-minimal
readonly REPO=https://github.com/mavistt/ShelterPlan-ICT.git
readonly ARCHIVE=https://codeload.github.com/mavistt/ShelterPlan-ICT/tar.gz
readonly PIP_INDEX_URL="${SHELTERPLAN_PIP_INDEX_URL:-https://pypi.org/simple}"

fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

[[ "$(id -u)" -eq 0 ]] || fail "Run with sudo/root."
[[ -r /etc/os-release ]] || fail "Cannot identify the operating system."
# shellcheck disable=SC1091
source /etc/os-release
[[ "${ID:-}" == ubuntu && "${VERSION_ID:-}" == "22.04" ]] || fail "Expected the verified Ubuntu 22.04 ECS; found ${PRETTY_NAME:-unknown}."
[[ "$(uname -m)" == x86_64 ]] || fail "Expected x86_64; found $(uname -m)."
if [[ -e "$APP_ROOT" ]]; then
  [[ -f "$APP_ROOT/.deployment-source" ]] || fail "$APP_ROOT already exists without this deployment marker; refusing to replace data."
  grep -Fxq "branch=$BRANCH" "$APP_ROOT/.deployment-source" || fail "$APP_ROOT belongs to a different deployment; refusing to replace data."
  printf 'Resuming the matching partial deployment in %s\n' "$APP_ROOT"
fi

apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
  ca-certificates git python3 python3-venv python3-pip python3-dev \
  build-essential libgomp1 curl

python3 - <<'PY'
import shutil
root = shutil.disk_usage("/")
if root.free < 15 * 1024**3:
    raise SystemExit(f"Need at least 15 GiB free on / for the repository, Git LFS assets and Python environment; found {root.free / 1024**3:.1f} GiB")
PY

if ! getent group shelterplan >/dev/null; then
  groupadd --system shelterplan
fi
if ! id shelterplan >/dev/null 2>&1; then
  useradd --system --gid shelterplan --home-dir /nonexistent --shell /usr/sbin/nologin shelterplan
fi

install -d -o shelterplan -g shelterplan -m 0750 "$DATA_ROOT" "$DATA_ROOT/trace" "$APP_ROOT/outputs"
if [[ ! -e "$APP_ROOT/.deployment-source" ]]; then
  install -d -o shelterplan -g shelterplan -m 0750 "$APP_ROOT"
  # The full Git pack transfer was unreliable from this ECS network. Pin the
  # codeload archive to the deployment branch commit and record its checksum.
  COMMIT="$(git ls-remote "$REPO" "refs/heads/$BRANCH" | awk 'NR == 1 {print $1}')"
  [[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || fail "Could not resolve deployment branch commit."
  ARCHIVE_TMP="$(mktemp /tmp/shelterplan-source.XXXXXX.tar.gz)"
  trap 'rm -f "$ARCHIVE_TMP"' EXIT
  curl --fail --location --silent --show-error --retry 3 --retry-all-errors \
    --connect-timeout 20 --max-time 900 "$ARCHIVE/$COMMIT" -o "$ARCHIVE_TMP"
  chown shelterplan:shelterplan "$ARCHIVE_TMP"
  runuser -u shelterplan -- tar -xzf "$ARCHIVE_TMP" --strip-components=1 -C "$APP_ROOT"
  ARCHIVE_SHA256="$(sha256sum "$ARCHIVE_TMP" | awk '{print $1}')"
  printf 'repository=https://github.com/mavistt/ShelterPlan-ICT\nbranch=%s\ncommit=%s\narchive_sha256=%s\n' \
    "$BRANCH" "$COMMIT" "$ARCHIVE_SHA256" > "$APP_ROOT/.deployment-source"
  chown shelterplan:shelterplan "$APP_ROOT/.deployment-source"
  chmod 0640 "$APP_ROOT/.deployment-source"
  rm -f "$ARCHIVE_TMP"
  trap - EXIT
else
  printf 'Preserving source already extracted at %s\n' "$APP_ROOT"
fi
[[ -f "$APP_ROOT/requirements-b.txt" && -f "$APP_ROOT/requirements-c.txt" \
   && -f "$APP_ROOT/agent/mcp_server.py" && -f "$APP_ROOT/backend/app.py" ]] \
  || fail "Downloaded source archive is missing expected application files."

python3 - <<'PY'
import sys
if sys.version_info < (3, 10):
    raise SystemExit(f"Python 3.10+ required, found {sys.version.split()[0]}")
print(f"Using Python {sys.version.split()[0]}")
PY
runuser -u shelterplan -- python3 -m venv "$APP_ROOT/.venv"
runuser -u shelterplan -- "$APP_ROOT/.venv/bin/python" -m pip install --index-url "$PIP_INDEX_URL" --upgrade --no-cache-dir pip
runuser -u shelterplan -- "$APP_ROOT/.venv/bin/python" -m pip install --index-url "$PIP_INDEX_URL" --no-cache-dir \
  -r "$APP_ROOT/requirements-b.txt" -r "$APP_ROOT/requirements-c.txt"
runuser -u shelterplan -- "$APP_ROOT/.venv/bin/python" -m pip check

install -d -m 0750 -o root -g shelterplan "$ENV_DIR"
if [[ ! -e "$ENV_DIR/shelterplan.env" ]]; then
  python3 - <<'PY'
from pathlib import Path
import grp
import os
import re
import secrets

source = Path("/opt/shelterplan/.env.production.example").read_text(encoding="utf-8")
source, count = re.subn(r"(?m)^SHELTERPLAN_MCP_API_KEY=.*$", f"SHELTERPLAN_MCP_API_KEY={secrets.token_hex(32)}", source)
if count != 1:
    raise SystemExit("Expected exactly one MCP API key placeholder in .env.production.example")
target = Path("/etc/shelterplan/shelterplan.env")
tmp = target.with_suffix(".env.tmp")
tmp.write_text(source, encoding="utf-8")
os.chmod(tmp, 0o640)
os.chown(tmp, 0, grp.getgrnam("shelterplan").gr_gid)
tmp.replace(target)
PY
else
  printf 'Preserving existing %s\n' "$ENV_DIR/shelterplan.env"
fi

install -d -o shelterplan -g shelterplan -m 0750 \
  "$APP_ROOT/outputs/module_b" "$APP_ROOT/outputs/module_b/runs" \
  "$APP_ROOT/outputs/module_c" "$DATA_ROOT/trace"
install -m 0644 "$APP_ROOT/deploy/systemd/shelterplan-b.service" "$UNIT_DIR/"
install -m 0644 "$APP_ROOT/deploy/systemd/shelterplan-c.service" "$UNIT_DIR/"
install -m 0644 "$APP_ROOT/deploy/systemd/shelterplan-mcp.service" "$UNIT_DIR/"
systemctl daemon-reload
systemctl enable --now shelterplan-b.service shelterplan-c.service shelterplan-mcp.service

for unit in shelterplan-b shelterplan-c shelterplan-mcp; do
  systemctl is-active --quiet "$unit" || {
    journalctl -u "$unit" -n 80 --no-pager
    fail "$unit did not become active."
  }
done

wait_for_http() {
  local url="$1"
  for _ in $(seq 1 60); do
    if curl --fail --silent "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  curl --fail --silent --show-error "$url" >/dev/null || fail "Timed out waiting for $url"
}

# systemd marks a unit active before Uvicorn has completed import/startup.
wait_for_http http://127.0.0.1:8000/healthz
wait_for_http http://127.0.0.1:8080/healthz
runuser -u shelterplan -- "$APP_ROOT/.venv/bin/python" "$APP_ROOT/scripts/healthcheck_stack.py"

printf '\nActive listeners (expected 127.0.0.1:8000, :8080, :8010 only):\n'
ss -lntp | awk 'NR == 1 || /127\.0\.0\.1:(8000|8080|8010)/'
printf '\nService status:\n'
systemctl --no-pager --plain status shelterplan-b shelterplan-c shelterplan-mcp | sed -n '1,45p'
printf '\nDeployment complete. MCP key was generated in %s and was not printed.\n' "$ENV_DIR/shelterplan.env"
