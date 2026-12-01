# deploy/engagement/network.tf
#
# HXO32: default-deny network posture for the engagement VPS. Ingress and
# egress are both deny-by-default; traffic only flows from the named
# allowlist variables declared in variables.tf. There is no echo-only
# provisioner here: the posture is enforced on the host by bootstrap.sh,
# which renders, validates and applies the nftables ruleset built from
# these same allowlists. This file remains the single source of truth for
# the intended posture.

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
