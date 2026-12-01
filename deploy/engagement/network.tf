# deploy/engagement/network.tf
#
# HXO32: default-deny network posture for the engagement VPS. Ingress and
# egress are both deny-by-default; traffic only flows from the named
# allowlist variables declared in variables.tf. The rendered ruleset is
# applied by bootstrap.sh; this file is the single source of truth.

locals {
  # Default-deny ingress: drop everything, then accept only the ingress
  # allowlist. The documentation CIDR 192.0.2.0/24 never ships as a default.
  ingress_rules = concat(
    ["ingress default-deny drop all"],
    [for cidr in var.ingress_allowlist_cidrs : "ingress accept from ${cidr}"],
  )

  # Default-deny egress: drop everything, then accept the general egress
  # allowlist plus the database-specific egress allowlist.
  egress_rules = concat(
    ["egress default-deny drop all"],
    [for cidr in var.egress_allowlist_cidrs : "egress accept to ${cidr}"],
    [for cidr in var.source_db_egress_cidrs : "db egress accept to ${cidr}"],
  )

  # Postgres listens on loopback (and the private interface only); it is
  # never exposed on a public address.
  postgres_listen_addresses = "127.0.0.1"
}

resource "terraform_data" "network_policy" {
  triggers_replace = {
    ingress_default_deny = true
    egress_default_deny   = true
    ingress_allowlist     = var.ingress_allowlist_cidrs
    egress_allowlist      = var.egress_allowlist_cidrs
    source_db_egress      = var.source_db_egress_cidrs
  }

  provisioner "local-exec" {
    command = "echo network policy: default-deny ingress and egress with named allowlists"
  }
}
