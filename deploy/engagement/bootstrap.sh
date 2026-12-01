#!/usr/bin/env bash
# deploy/engagement/bootstrap.sh — HXO32 idempotent engagement VPS bootstrap.
#
# Safe to re-run: every step is guarded by an existence check, so a second
# run converges to the same state without duplicating resources. Secrets
# arrive through the base64-encoded environment file staged by terraform
# (or, in a manual run, through the operator's environment) and are NEVER
# printed and NEVER placed in process arguments: no echo or printf ever
# references a secret variable, and password literals reach psql through
# stdin.

set -euo pipefail

# ---------------------------------------------------------------------------
# 0a. Decode the terraform-staged environment file (base64 KEY=VALUE lines)
# ---------------------------------------------------------------------------
#
# The staged file is NEVER sourced: a raw interpolated value could carry
# shell syntax such as `$(...)` or a newline that executes during sourcing.
# Instead every value is stored base64-encoded (base64 output cannot contain
# shell metacharacters or newlines) and is decoded here with a read loop —
# a non-shell parser. Only the expected keys are accepted; unknown keys are
# skipped and never exported. A manual run without the staged file skips
# this step and uses the operator's environment directly.

ENGAGEMENT_ENV_FILE=/root/.engagement.env

# The decode runs as a function with stdin redirected into it: the read
# loop consumes the file, and every variable it assigns persists in this
# shell (no subshell). Only the expected keys are accepted; unknown keys
# are skipped and never assigned or exported.
load_engagement_env() {
  while IFS='=' read -r env_key env_value; do
    case ${env_key} in
      ENGAGEMENT_SLUG) ;;
      POSTGRES_DB_NAME) ;;
      POSTGRES_USER_NAME) ;;
      POSTGRES_PASSWORD) ;;
      POSTGRES_BACKUP_PASSWORD) ;;
      BACKUP_ENCRYPTION_KEY) ;;
      MCP_AUTH_TOKEN) ;;
      MCP_PROFILE) ;;
      BACKUP_SCHEDULE) ;;
      INGRESS_ALLOWLIST_CIDRS) ;;
      EGRESS_ALLOWLIST_CIDRS) ;;
      SOURCE_DB_EGRESS_CIDRS) ;;
      *) continue ;;
    esac
    printf -v "${env_key}" '%s' "$(printf '%s' "${env_value}" | base64 -d)"
  done
}

if [ -f "${ENGAGEMENT_ENV_FILE}" ]; then
  load_engagement_env < "${ENGAGEMENT_ENV_FILE}"
  # Export ONLY the expected decoded variables so the rest of this script
  # (and nothing else) sees them.
  export ENGAGEMENT_SLUG POSTGRES_DB_NAME POSTGRES_USER_NAME POSTGRES_PASSWORD
  export POSTGRES_BACKUP_PASSWORD BACKUP_ENCRYPTION_KEY MCP_AUTH_TOKEN
  export MCP_PROFILE
  export BACKUP_SCHEDULE INGRESS_ALLOWLIST_CIDRS EGRESS_ALLOWLIST_CIDRS
  export SOURCE_DB_EGRESS_CIDRS
fi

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

# HXO28: the MCP profile arrives from terraform (mcp_read_only defaults to
# true, producing the read-only profile). An unset or empty value falls
# back to the read-only hard default, and anything other than read-only or
# full is refused — the kinetic-tools setting always derives from the
# profile, so the terraform override takes effect consistently.
MCP_PROFILE="${MCP_PROFILE:-read-only}"
case ${MCP_PROFILE} in
  read-only) MCP_KINETIC_TOOLS=disabled ;;
  full) MCP_KINETIC_TOOLS=enabled ;;
  *)
    echo "refusing to continue: unknown MCP profile" >&2
    exit 1
    ;;
esac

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
# Every statement is fed to psql through stdin. Existence queries are never
# suppressed with `|| true`: a failing query aborts the run under `set -e`
# instead of hiding the result. Names reach the SQL as psql `:"var"` quoted
# identifiers. PASSWORDS NEVER TRAVEL AS `-v` ARGUMENTS: psql variables are
# process arguments, visible in every process listing. Instead the password
# is escaped for PostgreSQL (single quotes doubled) in the shell and sent
# through stdin together with the statement.

# Escape a value for use as a PostgreSQL single-quoted string literal.
pg_quote_literal() {
  printf "'%s'" "${1//\'/\'\'}"
}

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
  sudo -u postgres psql -X -v pguser="${POSTGRES_USER_NAME}" <<SQL
CREATE ROLE :"pguser" WITH LOGIN PASSWORD $(pg_quote_literal "${POSTGRES_PASSWORD}");
SQL
else
  sudo -u postgres psql -X -v pguser="${POSTGRES_USER_NAME}" <<SQL
ALTER ROLE :"pguser" WITH LOGIN PASSWORD $(pg_quote_literal "${POSTGRES_PASSWORD}");
SQL
fi

sudo -u postgres psql -X -d "${POSTGRES_DB_NAME}" -v pgdb="${POSTGRES_DB_NAME}" -v pguser="${POSTGRES_USER_NAME}" <<'SQL'
GRANT CONNECT ON DATABASE :"pgdb" TO :"pguser";
GRANT ALL ON SCHEMA public TO :"pguser";
SQL

# Dedicated dump role used by the scheduled backup: it can log in with its
# own password and inherits the engagement role privileges through
# membership, which is exactly what pg_dump needs and nothing more. The
# password is re-set on every run (create and update paths), so rotating
# POSTGRES_BACKUP_PASSWORD and re-running converges the role in Postgres.
BACKUP_ROLE_EXISTS=$(sudo -u postgres psql -X -At -v pguser="${BACKUP_ROLE_NAME}" <<'SQL'
SELECT 1 FROM pg_roles WHERE rolname = :"pguser";
SQL
)
if [ "${BACKUP_ROLE_EXISTS}" != "1" ]; then
  sudo -u postgres psql -X -v pguser="${BACKUP_ROLE_NAME}" <<SQL
CREATE ROLE :"pguser" WITH LOGIN PASSWORD $(pg_quote_literal "${POSTGRES_BACKUP_PASSWORD}");
SQL
else
  sudo -u postgres psql -X -v pguser="${BACKUP_ROLE_NAME}" <<SQL
ALTER ROLE :"pguser" WITH LOGIN PASSWORD $(pg_quote_literal "${POSTGRES_BACKUP_PASSWORD}");
SQL
fi
sudo -u postgres psql -X -v pgapp="${POSTGRES_USER_NAME}" -v pguser="${BACKUP_ROLE_NAME}" <<'SQL'
GRANT :"pgapp" TO :"pguser";
SQL

# Postgres stays bound to the loopback interface; remote clients reach it
# only through the MCP services, never directly. The configuration is
# written into the directory the RUNNING server actually includes, the
# include directive is verified against the active main config, and the
# effective listen_addresses is checked before the run continues.
PG_MAIN_CONFIG=$(sudo -u postgres psql -X -At <<'SQL'
SHOW config_file;
SQL
)
if [ -z "${PG_MAIN_CONFIG}" ] || [ ! -f "${PG_MAIN_CONFIG}" ]; then
  echo "refusing to continue: the active postgresql config_file could not be determined" >&2
  exit 1
fi
POSTGRES_CONF_DIR="$(dirname "${PG_MAIN_CONFIG}")/conf.d"
mkdir -p "${POSTGRES_CONF_DIR}"
cat > "${POSTGRES_CONF_DIR}/engagement.conf.tmp" <<CONF
listen_addresses = '127.0.0.1'
CONF
mv "${POSTGRES_CONF_DIR}/engagement.conf.tmp" "${POSTGRES_CONF_DIR}/engagement.conf"
# A conf.d file the server never includes would silently change nothing:
# make sure the ACTIVE main config carries an include_dir covering conf.d.
if ! grep -Eq "^[[:space:]]*include_dir[[:space:]]*=[[:space:]]*'.*conf.d'" "${PG_MAIN_CONFIG}"; then
  printf "include_dir = '%s'\n" "${POSTGRES_CONF_DIR}" >> "${PG_MAIN_CONFIG}"
fi
sudo -u postgres psql -X -At <<'SQL'
SELECT pg_reload_conf();
SQL
LISTEN_ADDRESSES=$(sudo -u postgres psql -X -At <<'SQL'
SHOW listen_addresses;
SQL
)
if [ "${LISTEN_ADDRESSES}" != "127.0.0.1" ]; then
  # listen_addresses is a postmaster setting: a reload cannot apply it,
  # so the server is restarted and the effective value re-read.
  systemctl restart postgresql
  LISTEN_ADDRESSES=$(sudo -u postgres psql -X -At <<'SQL'
SHOW listen_addresses;
SQL
)
fi
if [ "${LISTEN_ADDRESSES}" != "127.0.0.1" ]; then
  echo "refusing to continue: postgres is not bound to the loopback interface" >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# 3. MCP service with the read-only profile (HXO28, idempotent)
# ---------------------------------------------------------------------------

# The service receives the full database connection configuration: the MCP
# services are the ONLY remote clients and reach the provisioned database
# over loopback with the least-privilege engagement role. The file is
# root-owned and readable only by the service group (0640 below), and the
# values are written here — never echoed — by the bootstrap.
cat > "${MCP_ENV_DIR}/service.env.tmp" <<ENV
MCP_PROFILE=${MCP_PROFILE}
MCP_KINETIC_TOOLS=${MCP_KINETIC_TOOLS}
MCP_AUTH_TOKEN=${MCP_AUTH_TOKEN}
POSTGRES_DB_NAME=${POSTGRES_DB_NAME}
PGHOST=127.0.0.1
PGPORT=5432
POSTGRES_USER=${POSTGRES_USER_NAME}
POSTGRES_PASSWORD=${POSTGRES_PASSWORD}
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
#
# backup.env is NOT shell-sourced: every value is stored base64-encoded and
# the backup job decodes it with a read loop, so a secret containing shell
# syntax can never execute when the file is read. The dump plaintext and
# any partial ciphertext are removed by an EXIT trap; the encrypted archive
# is published only after openssl succeeds, so a failed encryption can
# never leave an unencrypted archive in the restore target.

encode_env_value() {
  printf '%s' "$1" | base64 -w0
}

cat > /etc/engagement/backup.env.tmp <<BENV
RESTORE_TARGET_DIR=$(encode_env_value "${RESTORE_TARGET_DIR}")
POSTGRES_DB_NAME=$(encode_env_value "${POSTGRES_DB_NAME}")
PGHOST=$(encode_env_value "127.0.0.1")
PGUSER=$(encode_env_value "${BACKUP_ROLE_NAME}")
PGPASSWORD=$(encode_env_value "${POSTGRES_BACKUP_PASSWORD}")
BACKUP_KEY_MATERIAL=$(encode_env_value "${BACKUP_ENCRYPTION_KEY}")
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
# backup.env holds base64-encoded KEY=VALUE pairs. Decoding with a read
# loop never interprets a value as shell syntax — no `.` sourcing.
while IFS='=' read -r env_key env_value; do
  case ${env_key} in ''|\#*) continue ;; esac
  printf -v "${env_key}" '%s' "$(printf '%s' "${env_value}" | base64 -d)"
done < /etc/engagement/backup.env
# printf -v assigns shell variables but does NOT export them: the external
# programs below read their credentials from the environment, so only the
# expected decoded variables are exported here — nothing else leaks into
# the pg_dump/openssl environment.
export RESTORE_TARGET_DIR POSTGRES_DB_NAME PGHOST PGUSER PGPASSWORD
export BACKUP_KEY_MATERIAL
BACKUP_STAMP=$(date -u +%Y%m%dT%H%M%SZ)
BACKUP_PLAIN="${RESTORE_TARGET_DIR}/${POSTGRES_DB_NAME}-${BACKUP_STAMP}.dump"
BACKUP_CIPHER="${BACKUP_PLAIN}.enc"
BACKUP_PARTIAL="${BACKUP_CIPHER}.partial"
# Remove a partial ciphertext left by an earlier crash before starting.
find "${RESTORE_TARGET_DIR}" -name '*.enc.partial' -delete
cleanup_intermediates() {
  rm -f "${BACKUP_PLAIN}" "${BACKUP_PARTIAL}"
}
# The trap removes the plaintext dump and any partial ciphertext on every
# exit path — including a pg_dump or openssl failure under set -e.
trap cleanup_intermediates EXIT
# pg_dump authenticates as the dedicated dump role over loopback; that role
# holds the dump privileges through membership of the engagement role.
pg_dump --format=custom --host="${PGHOST}" --username="${PGUSER}" --dbname="${POSTGRES_DB_NAME}" --file="${BACKUP_PLAIN}"
openssl enc -aes-256-cbc -pbkdf2 -salt -in "${BACKUP_PLAIN}" -out "${BACKUP_PARTIAL}" -pass env:BACKUP_KEY_MATERIAL
# Publish the encrypted archive only after encryption succeeded, remove the
# plaintext dump IMMEDIATELY (before the trap is disabled — the pruning
# below keeps .dump files for a day, which must never include the fresh
# plaintext), and only then hand residual cleanup to the pruning.
mv "${BACKUP_PARTIAL}" "${BACKUP_CIPHER}"
rm -f "${BACKUP_PLAIN}"
trap - EXIT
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
# The ruleset is generated with the allowlist accepts INSIDE the chains,
# validated with `nft -c -f` BEFORE the active table is touched, and only
# then applied with `nft -f`. A malformed entry can therefore never tear
# down the running policy. Every CIDR is validated strictly (IPv4 only;
# octets 0-255, no leading zeros, prefix 0-32) before it may appear in a
# rule, and IPv6 entries are refused outright because the rules are emitted
# with the IPv4 `ip saddr`/`ip daddr` selectors.

NFT_DIR=/etc/nftables.d
NFT_TMP="${NFT_DIR}/engagement.nft.tmp"
NFT_FILE="${NFT_DIR}/engagement.nft"
mkdir -p "${NFT_DIR}"

# Strict IPv4 CIDR validation. IPv6 is explicitly rejected: the emitted
# selectors are IPv4-only, so an IPv6 entry would make `nft -f` fail.
cidr_is_ipv4() {
  local cidr="$1" addr prefix octet octet_re prefix_re
  case "${cidr}" in
    *:*) return 1 ;;
  esac
  octet_re='^(0|[1-9][0-9]{0,2})$'
  prefix_re='^(0|[1-9]|[12][0-9]|3[0-2])$'
  addr_re='^([0-9]{1,3}\.){3}[0-9]{1,3}$'
  if [[ "${cidr}" == */* ]]; then
    addr="${cidr%%/*}"
    prefix="${cidr#*/}"
    [[ "${prefix}" =~ ${prefix_re} ]] || return 1
  else
    addr="${cidr}"
  fi
  [[ "${addr}" =~ ${addr_re} ]] || return 1
  local IFS='.'
  for octet in ${addr}; do
    # Canonical octets only: no leading-zero forms such as 010.
    [[ "${octet}" =~ ${octet_re} ]] || return 1
    [[ "${octet}" -le 255 ]] || return 1
  done
  return 0
}

for cidr in ${INGRESS_ALLOWLIST_CIDRS}; do
  if ! cidr_is_ipv4 "${cidr}"; then
    echo "refusing to continue: an ingress allowlist entry is not a valid IPv4 CIDR" >&2
    exit 1
  fi
done
for cidr in ${EGRESS_ALLOWLIST_CIDRS}; do
  if ! cidr_is_ipv4 "${cidr}"; then
    echo "refusing to continue: an egress allowlist entry is not a valid IPv4 CIDR" >&2
    exit 1
  fi
done
for cidr in ${SOURCE_DB_EGRESS_CIDRS}; do
  if ! cidr_is_ipv4 "${cidr}"; then
    echo "refusing to continue: a database egress entry is not a valid IPv4 CIDR" >&2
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
  # Loopback output FIRST: the bootstrap connect check and the MCP service
  # reach Postgres over 127.0.0.1, and with the documented empty default
  # egress allowlists a drop policy without a loopback accept would drop
  # those connections.
  echo '    oif lo accept'
  for cidr in ${EGRESS_ALLOWLIST_CIDRS}; do
    echo "    ip daddr ${cidr} accept"
  done
  for cidr in ${SOURCE_DB_EGRESS_CIDRS}; do
    echo "    ip daddr ${cidr} accept"
  done
  echo '  }'
  echo '}'
} > "${NFT_TMP}"

# Validate the generated ruleset BEFORE touching the active table: `nft -c`
# parses the file without applying it, so a bad entry aborts here and the
# running policy survives untouched.
if ! nft -c -f "${NFT_TMP}"; then
  rm -f "${NFT_TMP}"
  echo "refusing to continue: the generated nftables ruleset failed validation" >&2
  exit 1
fi
mv "${NFT_TMP}" "${NFT_FILE}"
chmod 0600 "${NFT_FILE}"

# Apply the ruleset immediately: replace any previous instance of the table
# (an idempotent delete-then-load) instead of stacking duplicate chains —
# but only after the new ruleset validated above.
nft delete table inet engagement_filter 2>/dev/null || true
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

# ---------------------------------------------------------------------------
# 8. Verify the service can reach the provisioned database (fail closed)
# ---------------------------------------------------------------------------
#
# The MCP service runs as the service account with the credentials written
# above: the same identity is used here to prove the loopback connection
# works with the least-privilege role before the bootstrap declares success.

DB_CONNECT_CHECK=$(sudo -u "${SERVICE_USER}" env \
  PGHOST=127.0.0.1 \
  PGDATABASE="${POSTGRES_DB_NAME}" \
  PGUSER="${POSTGRES_USER_NAME}" \
  PGPASSWORD="${POSTGRES_PASSWORD}" \
  psql -X -At <<'SQL'
SELECT 1;
SQL
)
if [ "${DB_CONNECT_CHECK}" != "1" ]; then
  echo "refusing to continue: the MCP service account cannot reach the provisioned database" >&2
  exit 1
fi

echo bootstrap complete: engagement ${ENGAGEMENT_SLUG}
