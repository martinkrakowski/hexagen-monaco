# deploy/engagement/main.tf
#
# HXO32: per-client engagement environment. Provider-neutral definitions for
# one dedicated VPS, its own Postgres database, the MCP services (read-only
# by default per HXO28), scheduled backups pointing at the HXO29
# restore-target directory, and monitoring. Every resource uses the built-in
# `terraform_data` type so no cloud provider is required; the bootstrap
# shell script performs the actual idempotent provisioning.

locals {
  restore_target_dir = "/var/backups/engagement/restore-target"
  mcp_profile        = var.mcp_read_only ? "read-only" : "full"
}

# One dedicated VPS per client. The handle (address, user) is injected; this
# stack never provisions compute at a specific cloud.
resource "terraform_data" "engagement_vps" {
  triggers_replace = {
    slug     = var.engagement_slug
    host     = var.vps_host
    ssh_user = var.vps_ssh_user
  }

  provisioner "local-exec" {
    command = "echo preparing ${self.triggers_replace.slug} (credentials are supplied out of band)"
  }
}

# Dedicated Postgres database, provisioned idempotently by bootstrap.sh and
# bound to the loopback interface only.
resource "terraform_data" "postgres_database" {
  triggers_replace = {
    database = var.postgres_db_name
    role     = var.postgres_user
  }

  provisioner "local-exec" {
    command = "echo postgres ${self.triggers_replace.database} is provisioned by deploy/engagement/bootstrap.sh"
  }
}

# MCP services. The profile is read-only unless mcp_read_only is explicitly
# set to false (HXO28: no kinetic tools by default).
resource "terraform_data" "mcp_services" {
  triggers_replace = {
    profile         = local.mcp_profile
    read_only       = var.mcp_read_only
    auth_token_name = "mcp_auth_token" # only the variable NAME; the value stays sensitive
  }

  provisioner "local-exec" {
    command = "echo mcp profile ${self.triggers_replace.profile}"
  }
}

# Daily encrypted backups with a dedicated HXO29 restore-target directory.
resource "terraform_data" "scheduled_backups" {
  triggers_replace = {
    schedule           = var.backup_schedule
    restore_target_dir = local.restore_target_dir
  }

  provisioner "local-exec" {
    command = "echo backups scheduled at ${self.triggers_replace.schedule}"
  }
}

# Node and Postgres monitoring.
resource "terraform_data" "monitoring" {
  triggers_replace = {
    node_agent = "node"
    db_agent   = "postgres"
  }

  provisioner "local-exec" {
    command = "echo monitoring agents enabled"
  }
}
