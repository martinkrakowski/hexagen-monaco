# Per-client engagement environment (Terraform + idempotent bootstrap)

HXO32. This directory defines one dedicated VPS per client: its own Postgres
database, the MCP services (read-only by default per HXO28), scheduled
encrypted backups pointing at the HXO29 restore-target directory, and
monitoring. It is the provisioning side of the restore story: HXO29 restores
an engagement from the archives this stack produces, into the directory this
stack reserves.

The definitions are provider-neutral. Every resource uses the built-in
`terraform_data` type, so the stack applies against any VPS cloud; the
compute handle (address, SSH user) is injected through variables.

**Scope limit — read before applying:** `terraform apply` does NOT provision
anything. Because the stack is provider-neutral, every resource in `main.tf`
is a state marker that records the engagement configuration and gives
`terraform plan` a stable diff surface. The VPS itself, its Postgres
database, the MCP services, the backups, the host firewall and the
monitoring are provisioned and configured only by `bootstrap.sh`, run on
the VPS by the operator (see "Running the bootstrap" below). The shell
script performs the actual idempotent provisioning on the host.

## Prerequisites

- Terraform >= 1.6.0 on the operator workstation. The lane host itself never
  runs terraform; static verification lives in
  `packages/ontology/src/core/EngagementEnvValidator.ts` and its Vitest suite
  (`packages/ontology/__tests__/EngagementDeploy.test.ts`).
- SSH access to the dedicated VPS as an unprivileged user.
- The five secrets (below), held by the operator out of band.

## Secrets handling

Every secret enters through a variable with `sensitive = true` and no
default, so a plan with a missing secret fails instead of substituting a
placeholder. Neither the repo nor state-adjacent logs ever hold their
values. Supply them with `TF_VAR_*` environment variables or `-var` flags:

| Variable                   | Feeds                                  |
| -------------------------- | -------------------------------------- |
| `postgres_password`        | the least-privilege Postgres role      |
| `postgres_backup_password` | the dedicated pg_dump backup role      |
| `backup_encryption_key`    | backup encryption (HXO29 restore flow) |
| `ssh_public_key`           | operator access to the VPS             |
| `mcp_auth_token`           | bearer token gating the MCP endpoint   |

`terraform.tfvars.example` lists the secret variable names only. Never write
a real credential into any committed file; the static validator refuses
credential-shaped literals in every `.tf`, `.tfvars.example`, `.sh` and
README in this directory.

## What each file does

- `versions.tf` — Terraform version constraint (no cloud providers).
- `variables.tf` — non-secret configuration, the three named allowlist
  variables, and the four secrets.
- `main.tf` — state markers for the dedicated VPS handle, the Postgres
  database, the MCP services, scheduled backups, and monitoring. It does
  not provision anything; see the scope limit above.
- `network.tf` — default-deny ingress and egress posture composed from the
  named allowlists; Postgres stays bound to loopback.
- `outputs.tf` — topology outputs only; no secret is ever emitted.
- `bootstrap.sh` — idempotent host provisioning (below).

## Initial provision

```sh
cp terraform.tfvars.example terraform.tfvars   # then fill in neutral values
export TF_VAR_postgres_password='...'          # operator-supplied, not committed
export TF_VAR_backup_encryption_key='...'
export TF_VAR_ssh_public_key='...'
export TF_VAR_mcp_auth_token='...'
terraform init
terraform plan
terraform apply   # records state markers ONLY — nothing is provisioned
```

## Running the bootstrap (actual provisioning)

`terraform apply` does not provision the environment. The operator runs
`bootstrap.sh` on the VPS as root; secrets reach it through the environment,
never through command lines or committed files:

```sh
scp deploy/engagement/bootstrap.sh <vps>:/tmp/bootstrap.sh
ssh <vps> sudo install -m 0600 /dev/null /root/.engagement.env
# fill /root/.engagement.env on the VPS (mode 0600, root-owned) with:
#   ENGAGEMENT_SLUG, POSTGRES_DB_NAME, POSTGRES_USER_NAME,
#   POSTGRES_PASSWORD, POSTGRES_BACKUP_PASSWORD, BACKUP_ENCRYPTION_KEY,
#   MCP_AUTH_TOKEN, BACKUP_SCHEDULE,
#   INGRESS_ALLOWLIST_CIDRS, EGRESS_ALLOWLIST_CIDRS, SOURCE_DB_EGRESS_CIDRS
ssh <vps> 'sudo bash -c "set -a; . /root/.engagement.env; bash /tmp/bootstrap.sh"'
```

The network posture is deny-by-default: inbound and outbound traffic is
dropped unless the source or destination appears in
`ingress_allowlist_cidrs`, `egress_allowlist_cidrs` or
`source_db_egress_cidrs`. Start from empty allowlists and widen only when a
flow is proven necessary.

## Idempotent re-run

`bootstrap.sh` converges: re-running it after a bootstrap run (or after
drift) is safe. Every step is guarded:

- the service account is created only when `id -u` fails;
- the database and roles are created only when the existence query returns
  nothing (the role passwords are re-set on every run, which is idempotent);
- the nftables ruleset is regenerated in full and loaded with a
  delete-then-load of its own table, so no rules stack up;
- configuration files are written to a temp path and moved into place
  atomically, so a re-run replaces rather than appends;
- `systemctl enable --now` is convergent by definition.

```sh
# re-run the bootstrap exactly as in "Running the bootstrap"; or, to force a
# state-marker refresh on the operator side:
terraform apply -replace=terraform_data.engagement_vps
```

## Backups and the HXO29 restore target

The backup timer runs daily (`backup_schedule`, default 02:30 UTC):

1. `pg_dump --format=custom` of the engagement database, authenticated as
   the dedicated dump role (`engagement_app_backup`), which holds its dump
   privileges through membership of the engagement role;
2. symmetric encryption with `backup_encryption_key` via openssl;
3. the ciphertext lands in `/var/backups/engagement/restore-target`, the
   directory HXO29 treats as its restore source;
4. plaintext intermediates are removed immediately; ciphertext older than
   30 days is pruned.

Verify a backup after the first scheduled run:

```sh
ssh <vps> ls -l /var/backups/engagement/restore-target
# decrypt a sample archive with the backup key and pg_restore --list it
```

## HXO28 read-only MCP profile

`mcp_read_only` defaults to `true`. The bootstrap hard-codes
`MCP_PROFILE=read-only` and `MCP_KINETIC_TOOLS=disabled` into the service
environment; kinetic tools are unavailable unless an operator explicitly
sets `mcp_read_only = false` and re-provisions. The static validator fails
any change that enables kinetic tools by default.

## Monitoring

The monitor timer checks the MCP service and Postgres readiness on a
one-minute cadence and fails visibly when either is down. Wire the timer's
failure notifications into the operator's alerting when onboarding a client.

## Teardown / rollback

```sh
terraform destroy        # removes the terraform_data resources
```

Destroying the stack does not delete `/var/backups/engagement/restore-target`
contents; archive them for the client before decommissioning the VPS. To
roll back a bad bootstrap run, re-apply the previous ruleset and re-run
`bootstrap.sh` — every step converges, so a re-run after a partial failure
completes the missing pieces only.
