# deploy/engagement/main.tf
#
# HXO32: per-client engagement environment. This stack does NOT provision
# the VPS: the operator creates the dedicated VPS with their cloud provider
# of choice, out of band, and this stack takes the existing host through
# `vps_host` / `vps_ssh_user` (plus the operator SSH key). Terraform then
# applies the bootstrap and the network configuration to that host over
# ssh via `terraform_data.bootstrap_execution`, which uploads
# `bootstrap.sh` and runs it with secrets staged in a root-owned 0600
# environment file. No cloud provider and no credentials are declared
# here; Terraform module sources must be literal strings, so no module
# block exists in this stack at all.

locals {
  restore_target_dir = "/var/backups/engagement/restore-target"
  mcp_profile        = var.mcp_read_only ? "read-only" : "full"
}

  # Environment for the remote bootstrap session. Values travel in a file
  # (mode 0600, removed after the run) and every value is stored
  # base64-encoded: the file is NEVER sourced by a shell (a raw
  # interpolated value could execute shell syntax such as `$(...)` or
  # smuggle extra statements through a newline). `bootstrap.sh` decodes it
  # with a read loop — a non-shell parser — before use. Values never
  # travel through command-line arguments, which are visible in process
  # listings on the VPS.
  bootstrap_env = <<-ENV
    ENGAGEMENT_SLUG=${base64encode(var.engagement_slug)}
    POSTGRES_DB_NAME=${base64encode(var.postgres_db_name)}
    POSTGRES_USER_NAME=${base64encode(var.postgres_user)}
    POSTGRES_PASSWORD=${base64encode(var.postgres_password)}
    POSTGRES_BACKUP_PASSWORD=${base64encode(var.postgres_backup_password)}
    BACKUP_ENCRYPTION_KEY=${base64encode(var.backup_encryption_key)}
    MCP_AUTH_TOKEN=${base64encode(var.mcp_auth_token)}
    BACKUP_SCHEDULE=${base64encode(var.backup_schedule)}
    INGRESS_ALLOWLIST_CIDRS=${base64encode(join(" ", var.ingress_allowlist_cidrs))}
    EGRESS_ALLOWLIST_CIDRS=${base64encode(join(" ", var.egress_allowlist_cidrs))}
    SOURCE_DB_EGRESS_CIDRS=${base64encode(join(" ", var.source_db_egress_cidrs))}
    MCP_PROFILE=${base64encode(local.mcp_profile)}
  ENV
}

# The host is NOT created here: the operator provisions the dedicated VPS
# with their provider of choice and hands the running host to this stack
# through `vps_host` / `vps_ssh_user`. Terraform module sources must be
# literal strings, so a variable-driven module block is not an option; the
# stack therefore applies its configuration to the existing host only.

# Real provisioning of the engagement services onto the operator-provisioned
# VPS: upload the bootstrap script and its base64-encoded secret environment
# file, run the script as root, then shred both staged files. The address
# and ssh user enter through variables; the SSH key material is supplied by
# the operator out of band (never committed, never defaulted).
resource "terraform_data" "bootstrap_execution" {
  # Replacement must track EVERY effective configuration change: a changed
  # db name, role, schedule, allowlist or MCP profile re-runs the bootstrap.
  # Raw secret values are deliberately NOT hashed into the triggers (they
  # would surface as plain plan/state keys); rotation is driven instead by
  # the explicit `bootstrap_config_revision` variable the operator bumps.
  triggers_replace = {
    slug        = var.engagement_slug
    host        = var.vps_host
    ssh_user    = var.vps_ssh_user
    script_hash = filemd5("${path.module}/bootstrap.sh")
    # Explicit rotation/revision input for the secret variables (named in
    # variables.tf, never spelled out here): bump it to force a re-run
    # that converges the rotated values on the VPS.
    config_revision = var.bootstrap_config_revision
    # Every effective non-secret configuration key participates here, so a
    # changed schedule, allowlist, db name or profile replaces the
    # bootstrap execution instead of being silently skipped.
    db_name         = var.postgres_db_name
    db_user         = var.postgres_user
    backup_schedule = var.backup_schedule
    mcp_profile     = local.mcp_profile
    ingress_cidrs   = join(" ", var.ingress_allowlist_cidrs)
    egress_cidrs    = join(" ", var.egress_allowlist_cidrs)
    db_egress_cidrs = join(" ", var.source_db_egress_cidrs)
  }

  connection {
    type = "ssh"
    host = var.vps_host
    user = var.vps_ssh_user
  }

  provisioner "file" {
    source      = "${path.module}/bootstrap.sh"
    destination = "/tmp/engagement-bootstrap.sh"
  }

  provisioner "file" {
    content     = local.bootstrap_env
    destination = "/tmp/engagement-bootstrap.env"
  }

  provisioner "remote-exec" {
    inline = [
      "chmod 0600 /tmp/engagement-bootstrap.env",
      "sudo install -m 0600 /tmp/engagement-bootstrap.env /root/.engagement.env",
      "sudo install -m 0700 /tmp/engagement-bootstrap.sh /root/engagement-bootstrap.sh",
      # The staged secret files are removed on EVERY exit path: the EXIT
      # trap fires on success AND on failure (a bootstrap error or a dropped
      # ssh session must never leave /root/.engagement.env or the /tmp copy
      # behind). `|| true` keeps a shred failure from aborting the trap, and
      # bash preserves the pre-trap exit status because the trap never calls
      # exit — the bootstrap result is never masked by the cleanup.
      "sudo bash -c 'trap \"shred -u /root/.engagement.env /tmp/engagement-bootstrap.env /root/engagement-bootstrap.sh 2>/dev/null || true\" EXIT; bash /root/engagement-bootstrap.sh'",
    ]
  }
}
