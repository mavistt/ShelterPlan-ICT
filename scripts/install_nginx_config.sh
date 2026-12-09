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
if [[ ! "$SHELTERPLAN_DOMAIN" =~ ^([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$ ]]; then
  echo "Set SHELTERPLAN_DOMAIN to a DNS hostname in $ENV_FILE." >&2
  exit 1
fi
if [[ ! "$SHELTERPLAN_MCP_API_KEY" =~ ^[[:xdigit:]]{64}$ ]]; then
  echo "Set SHELTERPLAN_MCP_API_KEY to a 64-character hexadecimal value in $ENV_FILE." >&2
  exit 1
fi

umask 077
envsubst '${SHELTERPLAN_DOMAIN} ${SHELTERPLAN_MCP_API_KEY}' < "$TEMPLATE" > "$TARGET"
nginx -t
systemctl reload nginx
