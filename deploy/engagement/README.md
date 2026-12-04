# Per-client engagement environment (Terraform + idempotent bootstrap)

HXO32. This directory provisions one dedicated VPS per client: its own
Postgres database, the MCP services (read-only by default per HXO28),
scheduled encrypted backups pointing at the HXO29 restore-target directory,
and monitoring. It is the provisioning side of the restore story: HXO29
restores an engagement from the archives this stack produces, into the
directory this stack reserves.

`terraform apply` really provisions:

- nothing cloud-side: the dedicated VPS already exists — the operator
  creates it with their cloud provider of choice, out of band, and hands
  the running host to this stack (see "Existing VPS boundary" below);
- `terraform_data.bootstrap_execution` uploads `bootstrap.sh` to the VPS
  over ssh, runs it as root with secrets staged in a root-owned 0600
  environment file (base64-encoded values, decoded by a non-shell read
  loop — never sourced), and shreds the staged files afterwards.

The definitions remain provider-neutral: no cloud provider and no
credentials are declared in this stack. The compute handle (address, SSH
user) is injected through variables, and the operator's SSH key material
is supplied out of band.

## Existing VPS boundary — what this stack expects

This stack does not create the VPS, and it contains no Terraform module
block: Terraform requires a module's `source` to be a literal string, so
a variable-selected module is not an option here. Instead the operator
provisions the dedicated VPS with the tooling of their choice (console,
CLI, or a separate stack) and points this stack at the running host:

- the host is reachable at the address given in `vps_host` over ssh as
  the user in `vps_ssh_user`, with passwordless sudo;
- the operator's SSH key material is supplied out of band (an ssh agent
  or a key file outside this repository) and never enters this stack;
- `terraform_data.bootstrap_execution` is the only resource that touches
  secrets, through the ssh session it opens itself; `bootstrap.sh` applies
  the bootstrap and the network posture from `network.tf` on the host.

## Prerequisites

- Terraform >= 1.6.0 on the operator workstation. The lane host itself never
  runs terraform; static verification lives in
  `packages/ontology/src/core/EngagementEnvValidator.ts` and its Vitest suite
  (`packages/ontology/__tests__/EngagementDeploy.test.ts`).
- SSH access to the dedicated VPS as an unprivileged user with passwordless
  sudo (the terraform ssh connection runs `bootstrap.sh` as root).
- The five secrets (below), plus the already-provisioned VPS and the SSH
  key that reaches it, held by the operator out of band.

## Secrets handling

Every secret enters through a variable with `sensitive = true` and no
default, so a plan with a missing secret fails instead of substituting a
placeholder. Neither the repo nor state-adjacent logs ever hold their
values. Supply them with `TF_VAR_*` environment variables only — never with
`-var` flags, which place secret values in process arguments visible in
every process listing:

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
README in this directory. The same discipline holds on the host: the
bootstrap sends password literals to psql through stdin (never as `-v`
arguments, which are process arguments), and the backup job reads its
credentials from a base64-encoded key/value file with a non-shell parser
(never `.`-sourced).

## What each file does

- `versions.tf` — Terraform version constraint (no cloud providers).
- `variables.tf` — non-secret configuration, the three named allowlist
  variables, and the five secrets.
- `main.tf` — `terraform_data.bootstrap_execution`, which uploads and runs
  `bootstrap.sh` over ssh on the operator-provisioned VPS with the
  base64-encoded secret environment file.
- `network.tf` — default-deny ingress and egress posture composed from the
  named allowlists; Postgres stays bound to loopback. The posture is
  enforced on the host by `bootstrap.sh` (no echo-only provisioner).
- `outputs.tf` — topology outputs only; no secret is ever emitted.
- `bootstrap.sh` — idempotent host provisioning (below).

## Initial provision

```sh
cp terraform.tfvars.example terraform.tfvars   # then fill in neutral values
export TF_VAR_postgres_password='...'          # operator-supplied, not committed
export TF_VAR_postgres_backup_password='...'   # required; the backup role credential
export TF_VAR_backup_encryption_key='...'
export TF_VAR_ssh_public_key='...'
export TF_VAR_mcp_auth_token='...'
terraform init
terraform plan
terraform apply   # runs the bootstrap over ssh on the existing VPS
```

The secret checklist for any apply is the five exports above plus the
non-secret values in `terraform.tfvars` (including `vps_host`).

## Running the bootstrap

The terraform apply above runs the bootstrap itself; the ssh flow below is
the manual equivalent (for example after `terraform apply
-replace=terraform_data.bootstrap_execution` to re-provision the host).
Secrets reach the script through a base64-encoded key/value file that is
decoded by a non-shell read loop — the file is NEVER sourced, because a
sourced raw value could execute shell syntax:

```sh
scp deploy/engagement/bootstrap.sh <vps>:/tmp/bootstrap.sh
ssh <vps> sudo install -m 0600 /dev/null /root/.engagement.env
# fill /root/.engagement.env on the VPS (mode 0600, root-owned) with
# base64-encoded values, one KEY=base64 line each, for:
#   ENGAGEMENT_SLUG, POSTGRES_DB_NAME, POSTGRES_USER_NAME,
#   POSTGRES_PASSWORD, POSTGRES_BACKUP_PASSWORD, BACKUP_ENCRYPTION_KEY,
#   MCP_AUTH_TOKEN, BACKUP_SCHEDULE,
#   INGRESS_ALLOWLIST_CIDRS, EGRESS_ALLOWLIST_CIDRS, SOURCE_DB_EGRESS_CIDRS
# e.g.: printf 'ENGAGEMENT_SLUG=%s\n' "$(printf %s 'example-engagement' | base64 -w0)"
ssh <vps> 'sudo bash /tmp/bootstrap.sh'
```

The network posture is deny-by-default: inbound and outbound traffic is
dropped unless the source or destination appears in
`ingress_allowlist_cidrs`, `egress_allowlist_cidrs` or
`source_db_egress_cidrs`. Start from empty allowlists and widen only when a
flow is proven necessary. Allowlist entries are strict IPv4 CIDRs —
malformed entries (bad octets, bad prefixes, IPv6) are refused before the
ruleset is generated, and the generated ruleset is validated with
`nft -c -f` before the active table is replaced, so a bad entry can never
tear down the running policy.

## Idempotent re-run

`bootstrap.sh` converges: re-running it after a bootstrap run (or after
drift) is safe. Every step is guarded:

- the service account is created only when `id -u` fails;
- the database is created only when the existence query returns nothing,
  and the application and backup role passwords are re-set on every run
  (create and update paths), so rotating a password and re-running
  converges Postgres with the rotated value;
- the nftables ruleset is regenerated in full, validated, then loaded with
  a delete-then-load of its own table, so no rules stack up;
- configuration files are written to a temp path and moved into place
  atomically, so a re-run replaces rather than appends;
- `systemctl enable --now` is convergent by definition.

```sh
# re-provision through terraform:
terraform apply -replace=terraform_data.bootstrap_execution
# or re-run the bootstrap manually exactly as above
```

## Backups and the HXO29 restore target

The backup timer runs daily (`backup_schedule`, default 02:30 UTC):

1. `pg_dump --format=custom` of the engagement database, authenticated as
   the dedicated dump role (`engagement_app_backup`), which holds its dump
   privileges through membership of the engagement role;
2. symmetric encryption with `backup_encryption_key` via openssl;
3. the ciphertext is published (renamed into place) only after encryption
   succeeded, into `/var/backups/engagement/restore-target` — the
   directory HXO29 treats as its restore source;
4. an exit trap removes the plaintext dump and any partial ciphertext on
   every exit path, so a failed encryption never leaves an unencrypted
   archive behind; ciphertext older than 30 days is pruned.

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
terraform destroy        # removes the terraform_data resources; the operator-provisioned VPS is managed out of band
```

Destroying the stack does not delete `/var/backups/engagement/restore-target`
contents; archive them for the client before decommissioning the VPS. To
roll back a bad bootstrap run, re-apply the previous ruleset and re-run
`bootstrap.sh` — every step converges, so a re-run after a partial failure
completes the missing pieces only.
