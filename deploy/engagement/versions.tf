# deploy/engagement/versions.tf
#
# HXO32: per-client engagement environment. Provider-neutral on purpose:
# every resource below uses the built-in `terraform_data` resource type, so
# this stack applies against any VPS cloud. The concrete compute handle is
# injected through variables (see variables.tf), never invented here.

terraform {
  required_version = ">= 1.6.0"
}
