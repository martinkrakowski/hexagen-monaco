# deploy/engagement/outputs.tf
#
# HXO32: outputs. No secret is ever emitted; outputs describe the topology
# only. Anything derived from a sensitive variable would need
# `sensitive = true` — none is.

output "engagement_slug" {
  description = "Neutral slug of this engagement."
  value       = var.engagement_slug
}

output "mcp_profile" {
  description = "Effective MCP profile (read-only by default per HXO28)."
  value       = local.mcp_profile
}

output "restore_target_dir" {
  description = "HXO29 restore-target directory populated by the scheduled backups."
  value       = local.restore_target_dir
}

output "backup_schedule" {
  description = "Systemd timer expression of the daily backup."
  value       = var.backup_schedule
}
