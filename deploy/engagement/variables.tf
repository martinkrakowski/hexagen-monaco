# deploy/engagement/variables.tf
#
# HXO32: per-client engagement environment. Every secret enters through a
# variable with `sensitive = true` and NO default — the stack refuses to
# plan with an unset secret instead of silently substituting a placeholder.
# Non-secret variables carry neutral defaults; real values live in the
# operator's environment, never in this repository.

variable "engagement_slug" {
  description = "Neutral slug identifying this client engagement (no client names in the repo)."
  type        = string
}

variable "vps_host" {
  description = "Address of the dedicated VPS, supplied by the operator at apply time."
  type        = string
}

variable "vps_ssh_user" {
  description = "Unprivileged SSH user used for the bootstrap run."
  type        = string
  default     = "deploy"
}

# Provisioning boundary: the operator selects the module that provisions
# the VPS for their cloud. This stack declares no cloud provider and no
# credentials of its own; the selected module carries its provider
# configuration, whose credentials are supplied by the operator out of
# band and never committed.
variable "vps_module_source" {
  description = "Module source that provisions the dedicated VPS (e.g. a registry module for the engagement's cloud). Required; no default."
  type        = string
}

# --- Non-secret service configuration --------------------------------------

variable "postgres_db_name" {
  description = "Dedicated Postgres database created by bootstrap.sh."
  type        = string
  default     = "engagement_db"
}

variable "postgres_user" {
  description = "Least-privilege Postgres role for the engagement services."
  type        = string
  default     = "engagement_app"
}

variable "backup_schedule" {
  description = "Systemd timer OnCalendar expression for the daily backup."
  type        = string
  default     = "*-*-* 02:30:00"
}

# HXO28: the MCP profile is read-only by default. Kinetic tools stay
# disabled unless an operator explicitly overrides this variable.
variable "mcp_read_only" {
  description = "When true (the default) the MCP services run the read-only profile with kinetic tools disabled."
  type        = bool
  default     = true
}

# --- Named allowlists (default-deny network posture) ------------------------

variable "ingress_allowlist_cidrs" {
  description = "CIDRs allowed to open inbound connections; everything else is dropped."
  type        = list(string)
  default     = []
}

variable "egress_allowlist_cidrs" {
  description = "CIDRs the VPS may open outbound connections to; everything else is dropped."
  type        = list(string)
  default     = []
}

variable "source_db_egress_cidrs" {
  description = "CIDRs the Postgres service may reach (updates, replicas); everything else is dropped."
  type        = list(string)
  default     = []
}

# --- Secrets (sensitive, no default) ----------------------------------------
# HXO29 restore-target discipline: the backup key decrypts the engagement
# archives, so it never appears in state-adjacent logs or in this repo.

variable "postgres_password" {
  description = "Password of the least-privilege Postgres role. Supplied via TF_VAR_postgres_password."
  type        = string
  sensitive   = true
}

variable "backup_encryption_key" {
  description = "Key used to encrypt the scheduled backups consumed by the HXO29 restore flow. Supplied via TF_VAR_backup_encryption_key."
  type        = string
  sensitive   = true
}

variable "postgres_backup_password" {
  description = "Password of the dedicated pg_dump role used by the scheduled backup. Supplied via TF_VAR_postgres_backup_password."
  type        = string
  sensitive   = true
}

variable "ssh_public_key" {
  description = "Public half of the operator key installed on the VPS. Supplied via TF_VAR_ssh_public_key."
  type        = string
  sensitive   = true
}

variable "mcp_auth_token" {
  description = "Bearer token gating the MCP endpoint. Supplied via TF_VAR_mcp_auth_token."
  type        = string
  sensitive   = true
}
