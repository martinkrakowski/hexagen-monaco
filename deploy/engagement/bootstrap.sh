#!/usr/bin/env bash
# deploy/engagement/bootstrap.sh — HXO32 idempotent engagement VPS bootstrap.
#
# Safe to re-run: every step is guarded by an existence check, so a second
# run converges to the same state without duplicating resources. Secrets
# arrive through the environment injected by terraform and are NEVER printed:
# no echo or printf ever references a secret variable.

set -euo pipefail

ENGAGEMENT_SLUG="${ENGAGEMENT_SLUG:?engagement slug required}"
POSTGRES_DB_NAME="${POSTGRES_DB_NAME:-engagement_db}"
POSTGRES_USER_NAME="${POSTGRES_USER_NAME:-engagement_app}"
POSTGRES_PASSWORD="${POSTGRES_PASSWORD:?postgres credential required}"
POSTGRES_BACKUP_PASSWORD="${POSTGRES_BACKUP_PASSWORD:?backup role credential required}"
BACKUP_ENCRYPTION_KEY="${BACKUP_ENCRYPTION_KEY:?backup encryption key required}"
MCP_AUTH_TOKEN="${MCP_AUTH_TOKEN:?mcp auth token required}"
BACKUP_SCHEDULE="${BACKUP_SCHEDULE:-*-*-* 02:30:00}"
INGRESS_ALLOWLIST_CIDRS="${INGRESS_ALLOWLIST_CIDRS:-}"
EGRESS_ALLOWLIST_CIDRS="${EGRESS_ALLOWLIST_CIDRS:-}"
SOURCE_DB_EGRESS_CIDRS="${SOURCE_DB_EGRESS_CIDRS:-}"

# HXO28: the MCP profile is read-only and kinetic tools stay disabled; this
# is a hard default in the bootstrap, not a tunable.
MCP_PROFILE=read-only
MCP_KINETIC_TOOLS=disabled

RESTORE_TARGET_DIR=/var/backups/engagement/restore-target
MCP_ENV_DIR=/etc/engagement/mcp
MCP_SERVICE_NAME=engagement-mcp
BACKUP_SERVICE_NAME=engagement-backup
MONITOR_SERVICE_NAME=engagement-monitor
SERVICE_USER=engagement_run

umask 077

# ---------------------------------------------------------------------------
# 0. Postgres identifier validation (fail closed before any SQL is built)
# ---------------------------------------------------------------------------

# Database and role names are interpolated into SQL identifiers, so every
# name is validated against a strict format and then quoted as a PostgreSQL
# identifier — raw values never reach the SQL text unquoted.
valid_pg_identifier() {
  printf '%s' "$1" | grep -Eq '^[a-z_][a-z0-9_]{0,62}$'
}

BACKUP_ROLE_NAME="${POSTGRES_USER_NAME}_backup"

for pg_name in "${POSTGRES_DB_NAME}" "${POSTGRES_USER_NAME}" "${BACKUP_ROLE_NAME}"; do
  if ! valid_pg_identifier "${pg_name}"; then
    echo "refusing to continue: postgres identifier fails the strict format check" >&2
    exit 1
  fi
done

# ---------------------------------------------------------------------------
# 1. Service account and directories (idempotent)
# ---------------------------------------------------------------------------

id -u "${SERVICE_USER}" >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin "${SERVICE_USER}"

mkdir -p /var/backups/engagement "${RESTORE_TARGET_DIR}" "${MCP_ENV_DIR}" /etc/engagement
chown "${SERVICE_USER}":"${SERVICE_USER}" /var/backups/engagement "${RESTORE_TARGET_DIR}"

# ---------------------------------------------------------------------------
# 2. Dedicated Postgres database and least-privilege roles (idempotent)
# ---------------------------------------------------------------------------
#
# Every statement is fed to psql through stdin, where psql performs its own
# :var interpolation (-c does NOT interpolate; it sends the text verbatim).
# Existence queries are never suppressed with `|| true`: a failing query
# aborts the run under `set -e` instead of hiding the result. Names reach
# the SQL as psql `:"var"` quoted identifiers, never as raw interpolation.

DB_EXISTS=$(sudo -u postgres psql -X -At -v pgdb="${POSTGRES_DB_NAME}" <<'SQL'
SELECT 1 FROM pg_database WHERE datname = :"pgdb";
SQL
)
if [ "${DB_EXISTS}" != "1" ]; then
  sudo -u postgres psql -X -v pgdb="${POSTGRES_DB_NAME}" <<'SQL'
CREATE DATABASE :"pgdb";
SQL
fi

ROLE_EXISTS=$(sudo -u postgres psql -X -At -v pguser="${POSTGRES_USER_NAME}" <<'SQL'
SELECT 1 FROM pg_roles WHERE rolname = :"pguser";
SQL
)
if [ "${ROLE_EXISTS}" != "1" ]; then
  sudo -u postgres psql -X -v pguser="${POSTGRES_USER_NAME}" -v pgpass="${POSTGRES_PASSWORD}" <<'SQL'
CREATE ROLE :"pguser" WITH LOGIN PASSWORD :'pgpass';
SQL
else
  sudo -u postgres psql -X -v pguser="${POSTGRES_USER_NAME}" -v pgpass="${POSTGRES_PASSWORD}" <<'SQL'
ALTER ROLE :"pguser" WITH LOGIN PASSWORD :'pgpass';
SQL
fi

sudo -u postgres psql -X -v pgdb="${POSTGRES_DB_NAME}" -v pguser="${POSTGRES_USER_NAME}" <<'SQL'
GRANT CONNECT ON DATABASE :"pgdb" TO :"pguser";
GRANT ALL ON SCHEMA public TO :"pguser";
SQL

# Dedicated dump role used by the scheduled backup: it can log in with its
# own password and inherits the engagement role privileges through
# membership, which is exactly what pg_dump needs and nothing more.
BACKUP_ROLE_EXISTS=$(sudo -u postgres psql -X -At -v pguser="${BACKUP_ROLE_NAME}" <<'SQL'
SELECT 1 FROM pg_roles WHERE rolname = :"pguser";
SQL
)
if [ "${BACKUP_ROLE_EXISTS}" != "1" ]; then
  sudo -u postgres psql -X -v pguser="${BACKUP_ROLE_NAME}" -v pgpass="${POSTGRES_BACKUP_PASSWORD}" <<'SQL'
CREATE ROLE :"pguser" WITH LOGIN PASSWORD :'pgpass';
SQL
fi
sudo -u postgres psql -X -v pgapp="${POSTGRES_USER_NAME}" -v pguser="${BACKUP_ROLE_NAME}" <<'SQL'
GRANT :"pgapp" TO :"pguser";
SQL

# Postgres stays bound to the loopback interface; remote clients reach it
# only through the MCP services, never directly.
POSTGRES_CONF_DIR=/etc/postgresql/conf.d
mkdir -p "${POSTGRES_CONF_DIR}"
cat > "${POSTGRES_CONF_DIR}/engagement.conf.tmp" <<CONF
listen_addresses = '127.0.0.1'
CONF
mv "${POSTGRES_CONF_DIR}/engagement.conf.tmp" "${POSTGRES_CONF_DIR}/engagement.conf"

# ---------------------------------------------------------------------------
# 3. MCP service with the read-only profile (HXO28, idempotent)
# ---------------------------------------------------------------------------

cat > "${MCP_ENV_DIR}/service.env.tmp" <<ENV
MCP_PROFILE=${MCP_PROFILE}
MCP_KINETIC_TOOLS=${MCP_KINETIC_TOOLS}
MCP_AUTH_TOKEN=${MCP_AUTH_TOKEN}
ENV
mv "${MCP_ENV_DIR}/service.env.tmp" "${MCP_ENV_DIR}/service.env"
chown root:"${SERVICE_USER}" "${MCP_ENV_DIR}/service.env"
chmod 0640 "${MCP_ENV_DIR}/service.env"

# The MCP server binary itself ships with the engagement release image;
# the unit below only wires the read-only profile environment to it.
cat > /etc/systemd/system/${MCP_SERVICE_NAME}.service.tmp <<UNIT
[Unit]
Description=engagement MCP service - read-only profile
After=network.target postgresql.service

[Service]
User=${SERVICE_USER}
EnvironmentFile=${MCP_ENV_DIR}/service.env
ExecStart=/usr/local/bin/engagement-mcp-real
Restart=on-failure
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=/var/backups/engagement

[Install]
WantedBy=multi-user.target
UNIT
mv /etc/systemd/system/${MCP_SERVICE_NAME}.service.tmp /etc/systemd/system/${MCP_SERVICE_NAME}.service

# ---------------------------------------------------------------------------
# 4. Scheduled encrypted backups with the HXO29 restore target (idempotent)
# ---------------------------------------------------------------------------

cat > /etc/engagement/backup.env.tmp <<BENV
RESTORE_TARGET_DIR=${RESTORE_TARGET_DIR}
POSTGRES_DB_NAME=${POSTGRES_DB_NAME}
PGHOST=127.0.0.1
PGUSER=${BACKUP_ROLE_NAME}
PGPASSWORD=${POSTGRES_BACKUP_PASSWORD}
BACKUP_KEY_MATERIAL=${BACKUP_ENCRYPTION_KEY}
BENV
mv /etc/engagement/backup.env.tmp /etc/engagement/backup.env
# 0640 root:engagement_run — the backup job runs as engagement_run and must
# be able to read this file; the group bit keeps it inaccessible to others.
chown root:"${SERVICE_USER}" /etc/engagement/backup.env
chmod 0640 /etc/engagement/backup.env

cat > /usr/local/bin/engagement-backup <<'BACKUP'
#!/usr/bin/env bash
set -eu
umask 077
. /etc/engagement/backup.env
BACKUP_STAMP=$(date -u +%Y%m%dT%H%M%SZ)
BACKUP_PLAIN="${RESTORE_TARGET_DIR}/${POSTGRES_DB_NAME}-${BACKUP_STAMP}.dump"
# pg_dump authenticates as the dedicated dump role over loopback; that role
# holds the dump privileges through membership of the engagement role.
pg_dump --format=custom --host="${PGHOST}" --username="${PGUSER}" --dbname="${POSTGRES_DB_NAME}" --file="${BACKUP_PLAIN}"
openssl enc -aes-256-cbc -pbkdf2 -salt -in "${BACKUP_PLAIN}" -out "${BACKUP_PLAIN}.enc" -pass env:BACKUP_KEY_MATERIAL
rm -f "${BACKUP_PLAIN}"
find "${RESTORE_TARGET_DIR}" -name '*.dump' -mtime +1 -delete
find "${RESTORE_TARGET_DIR}" -name '*.dump.enc' -mtime +30 -delete
BACKUP
chmod 0750 /usr/local/bin/engagement-backup
chown root:"${SERVICE_USER}" /usr/local/bin/engagement-backup

cat > /etc/systemd/system/${BACKUP_SERVICE_NAME}.service.tmp <<UNIT
[Unit]
Description=engagement daily pg_dump backup into the restore target
OnFailure=engagement-monitor@backup.service

[Service]
Type=oneshot
User=${SERVICE_USER}
EnvironmentFile=/etc/engagement/backup.env
ExecStart=/usr/local/bin/engagement-backup
UNIT
mv /etc/systemd/system/${BACKUP_SERVICE_NAME}.service.tmp /etc/systemd/system/${BACKUP_SERVICE_NAME}.service

cat > /etc/systemd/system/${BACKUP_SERVICE_NAME}.timer.tmp <<UNIT
[Unit]
Description=daily engagement backup timer

[Timer]
OnCalendar=${BACKUP_SCHEDULE}
Persistent=true
Unit=${BACKUP_SERVICE_NAME}.service

[Install]
WantedBy=timers.target
UNIT
mv /etc/systemd/system/${BACKUP_SERVICE_NAME}.timer.tmp /etc/systemd/system/${BACKUP_SERVICE_NAME}.timer

# ---------------------------------------------------------------------------
# 5. Default-deny host firewall from the named allowlists (idempotent)
# ---------------------------------------------------------------------------
#
# The ruleset is generated with the allowlist accepts INSIDE the chains, is
# loaded with `nft -f`, and is registered in the host nftables configuration
# so a service reload re-applies it. Every CIDR is validated against a
# strict format before it may appear in a rule.

NFT_DIR=/etc/nftables.d
NFT_TMP="${NFT_DIR}/engagement.nft.tmp"
NFT_FILE="${NFT_DIR}/engagement.nft"
mkdir -p "${NFT_DIR}"

cidr_is_safe() {
  printf '%s' "$1" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}(/[0-9]{1,2})?$|^[0-9A-Fa-f:]+(/[0-9]{1,3})?$'
}

for cidr in ${INGRESS_ALLOWLIST_CIDRS}; do
  if ! cidr_is_safe "${cidr}"; then
    echo "refusing to continue: an ingress allowlist entry fails the CIDR format check" >&2
    exit 1
  fi
done
for cidr in ${EGRESS_ALLOWLIST_CIDRS}; do
  if ! cidr_is_safe "${cidr}"; then
    echo "refusing to continue: an egress allowlist entry fails the CIDR format check" >&2
    exit 1
  fi
done
for cidr in ${SOURCE_DB_EGRESS_CIDRS}; do
  if ! cidr_is_safe "${cidr}"; then
    echo "refusing to continue: a database egress entry fails the CIDR format check" >&2
    exit 1
  fi
done

{
  echo 'table inet engagement_filter {'
  echo '  chain ingress {'
  echo '    type filter hook input priority 0; policy drop;'
  echo '    ct state established,related accept'
  echo '    iif lo accept'
  for cidr in ${INGRESS_ALLOWLIST_CIDRS}; do
    echo "    ip saddr ${cidr} accept"
  done
  echo '  }'
  echo '  chain egress {'
  echo '    type filter hook output priority 0; policy drop;'
  echo '    ct state established,related accept'
  for cidr in ${EGRESS_ALLOWLIST_CIDRS}; do
    echo "    ip daddr ${cidr} accept"
  done
  for cidr in ${SOURCE_DB_EGRESS_CIDRS}; do
    echo "    ip daddr ${cidr} accept"
  done
  echo '  }'
  echo '}'
} > "${NFT_TMP}"
mv "${NFT_TMP}" "${NFT_FILE}"
chmod 0600 "${NFT_FILE}"

# Apply the ruleset immediately: replace any previous instance of the table
# (an idempotent delete-then-load) instead of stacking duplicate chains.
if nft list table inet engagement_filter >/dev/null 2>&1; then
  nft delete table inet engagement_filter
fi
nft -f "${NFT_FILE}"

# Load the generated ruleset through the host nftables configuration so a
# reboot or `systemctl restart nftables` re-applies it.
NFT_CONF=/etc/sysconfig/nftables.conf
if [ ! -f "${NFT_CONF}" ]; then
  NFT_CONF=/etc/nftables.conf
fi
if ! grep -q 'nftables.d/engagement.nft' "${NFT_CONF}" 2>/dev/null; then
  printf '\n# engagement default-deny ruleset (managed by bootstrap.sh)\ninclude "/etc/nftables.d/engagement.nft"\n' >> "${NFT_CONF}"
fi

# ---------------------------------------------------------------------------
# 6. Node and Postgres monitoring (idempotent)
# ---------------------------------------------------------------------------

cat > /usr/local/bin/engagement-monitor <<'MON'
#!/usr/bin/env bash
set -eu
systemctl is-active --quiet engagement-mcp.service
pg_isready -q
MON
chmod 0755 /usr/local/bin/engagement-monitor

cat > /etc/systemd/system/${MONITOR_SERVICE_NAME}.timer.tmp <<UNIT
[Unit]
Description=engagement health check timer

[Timer]
OnCalendar=*-*-* *:*:00
Unit=${MONITOR_SERVICE_NAME}.service

[Install]
WantedBy=timers.target
UNIT
mv /etc/systemd/system/${MONITOR_SERVICE_NAME}.timer.tmp /etc/systemd/system/${MONITOR_SERVICE_NAME}.timer

cat > /etc/systemd/system/${MONITOR_SERVICE_NAME}.service.tmp <<UNIT
[Unit]
Description=engagement health check

[Service]
Type=oneshot
ExecStart=/usr/local/bin/engagement-monitor
UNIT
mv /etc/systemd/system/${MONITOR_SERVICE_NAME}.service.tmp /etc/systemd/system/${MONITOR_SERVICE_NAME}.service

# ---------------------------------------------------------------------------
# 7. Enable services (idempotent, converging)
# ---------------------------------------------------------------------------

systemctl daemon-reload
systemctl enable --now nftables.service
systemctl enable --now ${MCP_SERVICE_NAME}.service
systemctl enable --now ${BACKUP_SERVICE_NAME}.timer
systemctl enable --now ${MONITOR_SERVICE_NAME}.timer

echo bootstrap complete: engagement ${ENGAGEMENT_SLUG}
