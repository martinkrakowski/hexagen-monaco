# deploy/engagement/main.tf
#
# HXO32: per-client engagement environment.
#
# SCOPE — READ BEFORE APPLYING: `terraform apply` does NOT provision the
# VPS, Postgres, MCP, backups, firewall or monitoring. This stack is
# provider-neutral by design (built-in `terraform_data` only, no cloud
# provider), so every resource below is a pure STATE MARKER: it records the
# engagement configuration in Terraform state and gives `terraform plan` a
# stable diff surface for configuration changes. The actual provisioning
# and configuration happen ONLY when the operator runs `bootstrap.sh` on
# the VPS, as documented in README.md under "Running the bootstrap".

locals {
  restore_target_dir = "/var/backups/engagement/restore-target"
  mcp_profile        = var.mcp_read_only ? "read-only" : "full"
}

# State marker for the engagement handle (address, SSH user). No compute is
# created by this resource; the VPS itself is acquired out of band.
resource "terraform_data" "engagement_vps" {
  triggers_replace = {
    slug     = var.engagement_slug
    host     = var.vps_host
    ssh_user = var.vps_ssh_user
  }
}

# State marker for the dedicated Postgres database. The database, its role
# and the loopback binding are provisioned by bootstrap.sh on the VPS.
resource "terraform_data" "postgres_database" {
  triggers_replace = {
    database = var.postgres_db_name
    role     = var.postgres_user
  }
}

# State marker for the MCP services. The profile is read-only unless
# mcp_read_only is explicitly set to false (HXO28: no kinetic tools by
# default); bootstrap.sh enforces the profile on the host.
resource "terraform_data" "mcp_services" {
  triggers_replace = {
    profile         = local.mcp_profile
    read_only       = var.mcp_read_only
    auth_token_name = "mcp_auth_token" # only the variable NAME; the value stays sensitive
  }
}

# State marker for the daily encrypted backups and the dedicated HXO29
# restore-target directory. The timer, dump job and directory are
# provisioned by bootstrap.sh on the VPS.
resource "terraform_data" "scheduled_backups" {
  triggers_replace = {
    schedule           = var.backup_schedule
    restore_target_dir = local.restore_target_dir
  }
}

# State marker for node and Postgres monitoring. The monitor unit and timer
# are provisioned by bootstrap.sh on the VPS.
resource "terraform_data" "monitoring" {
  triggers_replace = {
    node_agent = "node"
    db_agent   = "postgres"
  }
}
