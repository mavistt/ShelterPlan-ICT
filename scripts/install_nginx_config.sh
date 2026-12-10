#!/usr/bin/env bash
set -euo pipefail

ENV_FILE=/etc/shelterplan/shelterplan.env
TEMPLATE=/opt/shelterplan/deploy/nginx/shelterplan.conf.template
TARGET=/etc/nginx/conf.d/shelterplan.conf

if [[ ! -r "$ENV_FILE" ]]; then
  echo "Missing $ENV_FILE" >&2
  exit 1
fi
set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a
: "${SHELTERPLAN_DOMAIN:?Set SHELTERPLAN_DOMAIN in $ENV_FILE}"
: "${SHELTERPLAN_MCP_API_KEY:?Set SHELTERPLAN_MCP_API_KEY in $ENV_FILE}"
if ! python3 - "$SHELTERPLAN_DOMAIN" <<'PY'
import ipaddress
import re
import sys

value = sys.argv[1]
try:
    address = ipaddress.IPv4Address(value)
    if not address.is_global:
        raise SystemExit(1)
except ipaddress.AddressValueError:
    pattern = r"(?=^.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}"
    if not re.fullmatch(pattern, value):
        raise SystemExit(1)
PY
then
  echo "Set SHELTERPLAN_DOMAIN to a DNS hostname or public IPv4 address in $ENV_FILE." >&2
  exit 1
fi
if [[ ! "$SHELTERPLAN_MCP_API_KEY" =~ ^[[:xdigit:]]{64}$ ]]; then
  echo "Set SHELTERPLAN_MCP_API_KEY to a 64-character hexadecimal value in $ENV_FILE." >&2
  exit 1
fi

# Nginx workers must read the built D assets but should not join the B/C service group.
DIST=/opt/shelterplan/frontend/dist
if [[ -d "$DIST" ]]; then
  chmod 0751 /opt/shelterplan
  chown -R root:www-data "$DIST"
  find "$DIST" -type d -exec chmod 0755 {} +
  find "$DIST" -type f -exec chmod 0644 {} +
fi

umask 077
envsubst '${SHELTERPLAN_DOMAIN} ${SHELTERPLAN_MCP_API_KEY}' < "$TEMPLATE" > "$TARGET"
nginx -t
systemctl reload nginx

# Certbot's six-day IP certificates need frequent unattended renewal checks.
if [[ -x /opt/certbot/bin/certbot \
      && -f "/etc/letsencrypt/live/${SHELTERPLAN_DOMAIN}/fullchain.pem" \
      && -f /opt/shelterplan/deploy/systemd/shelterplan-certbot-renew.service \
      && -f /opt/shelterplan/deploy/systemd/shelterplan-certbot-renew.timer \
      && -f /opt/shelterplan/deploy/systemd/10-reload-nginx ]]; then
  install -o root -g root -m 0644 \
    /opt/shelterplan/deploy/systemd/shelterplan-certbot-renew.service \
    /etc/systemd/system/shelterplan-certbot-renew.service
  install -o root -g root -m 0644 \
    /opt/shelterplan/deploy/systemd/shelterplan-certbot-renew.timer \
    /etc/systemd/system/shelterplan-certbot-renew.timer
  install -d -o root -g root -m 0755 /etc/letsencrypt/renewal-hooks/deploy
  install -o root -g root -m 0750 \
    /opt/shelterplan/deploy/systemd/10-reload-nginx \
    /etc/letsencrypt/renewal-hooks/deploy/10-reload-nginx
  systemctl daemon-reload
  systemctl enable --now shelterplan-certbot-renew.timer
fi
