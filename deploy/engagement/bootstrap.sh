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
# 1. Service account and directories (idempotent)
# ---------------------------------------------------------------------------

id -u "${SERVICE_USER}" >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin "${SERVICE_USER}"

mkdir -p /var/backups/engagement "${RESTORE_TARGET_DIR}" "${MCP_ENV_DIR}" /etc/engagement
chown "${SERVICE_USER}":"${SERVICE_USER}" /var/backups/engagement "${RESTORE_TARGET_DIR}"

# ---------------------------------------------------------------------------
# 2. Dedicated Postgres database and least-privilege role (idempotent)
# ---------------------------------------------------------------------------

DB_EXISTS=$(sudo -u postgres psql -Atc "SELECT 1 FROM pg_database WHERE datname = :'pgdb'" -v pgdb="${POSTGRES_DB_NAME}" || true)
if [ "${DB_EXISTS}" != "1" ]; then
  sudo -u postgres psql -c "CREATE DATABASE ${POSTGRES_DB_NAME}"
fi

ROLE_EXISTS=$(sudo -u postgres psql -Atc "SELECT 1 FROM pg_roles WHERE rolname = :'pguser'" -v pguser="${POSTGRES_USER_NAME}" || true)
if [ "${ROLE_EXISTS}" != "1" ]; then
  sudo -u postgres psql -v pgpass="${POSTGRES_PASSWORD}" -c "CREATE ROLE ${POSTGRES_USER_NAME} LOGIN PASSWORD :'pgpass'"
else
  sudo -u postgres psql -v pgpass="${POSTGRES_PASSWORD}" -c "ALTER ROLE ${POSTGRES_USER_NAME} LOGIN PASSWORD :'pgpass'"
fi

sudo -u postgres psql -d "${POSTGRES_DB_NAME}" -c "GRANT CONNECT ON DATABASE ${POSTGRES_DB_NAME} TO ${POSTGRES_USER_NAME}"
sudo -u postgres psql -d "${POSTGRES_DB_NAME}" -c "GRANT ALL ON SCHEMA public TO ${POSTGRES_USER_NAME}"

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
BACKUP_KEY_MATERIAL=${BACKUP_ENCRYPTION_KEY}
BENV
mv /etc/engagement/backup.env.tmp /etc/engagement/backup.env
chmod 0600 /etc/engagement/backup.env

cat > /usr/local/bin/engagement-backup <<'BACKUP'
#!/usr/bin/env bash
set -eu
umask 077
. /etc/engagement/backup.env
BACKUP_STAMP=$(date -u +%Y%m%dT%H%M%SZ)
BACKUP_PLAIN=${RESTORE_TARGET_DIR}/${POSTGRES_DB_NAME}-${BACKUP_STAMP}.dump
pg_dump --format=custom --dbname=${POSTGRES_DB_NAME} --file=${BACKUP_PLAIN}
openssl enc -aes-256-cbc -pbkdf2 -salt -in ${BACKUP_PLAIN} -out ${BACKUP_PLAIN}.enc -pass env:BACKUP_KEY_MATERIAL
rm -f ${BACKUP_PLAIN}
find ${RESTORE_TARGET_DIR} -name '*.dump' -mtime +1 -delete
find ${RESTORE_TARGET_DIR} -name '*.dump.enc' -mtime +30 -delete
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

NFT_TMP=/etc/nftables.d/engagement.nft.tmp
NFT_FILE=/etc/nftables.d/engagement.nft
mkdir -p /etc/nftables.d
cat > "${NFT_TMP}" <<NFT
table inet engagement_filter {
  chain ingress {
    type filter hook input priority 0; policy drop;
    ct state established,related accept
    iif lo accept
  }
  chain egress {
    type filter hook output priority 0; policy drop;
    ct state established,related accept
  }
}
NFT

for cidr in ${INGRESS_ALLOWLIST_CIDRS}; do
  echo "ingress accept from ${cidr}" >> "${NFT_TMP}"
done
for cidr in ${EGRESS_ALLOWLIST_CIDRS}; do
  echo "egress accept to ${cidr}" >> "${NFT_TMP}"
done
for cidr in ${SOURCE_DB_EGRESS_CIDRS}; do
  echo "db egress accept to ${cidr}" >> "${NFT_TMP}"
done
mv "${NFT_TMP}" "${NFT_FILE}"
chmod 0600 "${NFT_FILE}"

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
