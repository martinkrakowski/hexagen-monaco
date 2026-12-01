# deploy/engagement/main.tf
#
# HXO32: per-client engagement environment. This stack DOES provision: the
# dedicated VPS is created by the module selected through the
# `vps_module_source` variable (the operator chooses the module matching
# their cloud), and the services are configured on it by
# `terraform_data.bootstrap_execution`, which uploads `bootstrap.sh` over
# ssh and runs it with secrets injected through a root-owned 0600
# environment file. No cloud provider and no credentials are declared here:
# the selected module brings its own provider configuration, supplied by
# the operator out of band (never committed, never defaulted).

locals {
  restore_target_dir = "/var/backups/engagement/restore-target"
  mcp_profile        = var.mcp_read_only ? "read-only" : "full"

  # Environment for the remote bootstrap session. Values travel in a file
  # (mode 0600, removed after the run) and are sourced into the session
  # environment — never through command-line arguments, which are visible
  # in process listings on the VPS.
  bootstrap_env = <<-ENV
    ENGAGEMENT_SLUG=${var.engagement_slug}
    POSTGRES_DB_NAME=${var.postgres_db_name}
    POSTGRES_USER_NAME=${var.postgres_user}
    POSTGRES_PASSWORD=${var.postgres_password}
    POSTGRES_BACKUP_PASSWORD=${var.postgres_backup_password}
    BACKUP_ENCRYPTION_KEY=${var.backup_encryption_key}
    MCP_AUTH_TOKEN=${var.mcp_auth_token}
    BACKUP_SCHEDULE=${var.backup_schedule}
    INGRESS_ALLOWLIST_CIDRS=${join(" ", var.ingress_allowlist_cidrs)}
    EGRESS_ALLOWLIST_CIDRS=${join(" ", var.egress_allowlist_cidrs)}
    SOURCE_DB_EGRESS_CIDRS=${join(" ", var.source_db_egress_cidrs)}
  ENV
}

# Provider-selected provisioning boundary. `vps_module_source` is a
# documented, required variable: the operator points it at the module for
# their cloud, which creates the dedicated VPS. This stack never hard-codes
# a provider, a region, an image or a credential.
module "engagement_vps" {
  source = var.vps_module_source
}

# Real provisioning of the engagement services: upload the bootstrap script
# and its secret environment file, run the script as root, then shred both
# staged files. The connection uses the VPS handle the module produced
# (address and ssh user enter through variables, not credentials).
resource "terraform_data" "bootstrap_execution" {
  triggers_replace = {
    slug        = var.engagement_slug
    host        = var.vps_host
    ssh_user    = var.vps_ssh_user
    script_hash = filemd5("${path.module}/bootstrap.sh")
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
      "sudo bash -c 'set -a; . /root/.engagement.env; bash /root/engagement-bootstrap.sh'",
      "sudo shred -u /root/.engagement.env /tmp/engagement-bootstrap.env /root/engagement-bootstrap.sh",
    ]
  }
}
