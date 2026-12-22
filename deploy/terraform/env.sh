#!/bin/sh
# Run Terraform for one named environment, so its settings and its state can never be mixed up with
# another environment's.
#
#   deploy/terraform/env.sh <aws|gcp|digitalocean|server> <environment> <terraform command> [args...]
#   deploy/terraform/env.sh aws staging plan
#   deploy/terraform/env.sh aws staging deploy -var image=registry.example.com/draftmesh:1.2.3
#
# It reads two files you write (examples are beside them):
#   deploy/environments/<cloud>/<environment>.tfvars        the settings
#   deploy/environments/<cloud>/<environment>.s3.tfbackend  where the state is kept (an S3 bucket or
#                                                           an S3-compatible one)
#
# `deploy` is plan and apply in one, without a prompt, for CI. It refuses a plan that would delete or
# replace the data disk. Every other command is passed to Terraform as it is.
set -eu
usage() { sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }
die() { echo "env.sh: $*" >&2; exit 1; }
[ $# -ge 3 ] || usage
cloud="$1"; environment="$2"; action="$3"; shift 3
case "$cloud" in aws|gcp|digitalocean|server) ;; *) usage ;; esac
case "$environment" in ''|*[!a-z0-9-]*) die "an environment name is lower-case letters, digits and dashes" ;; esac

here="$(cd "$(dirname "$0")" && pwd)"
settings="$here/../environments/$cloud/$environment"
[ -f "$settings.tfvars" ] || die "no deploy/environments/$cloud/$environment.tfvars"
[ -f "$settings.s3.tfbackend" ] || die "no deploy/environments/$cloud/$environment.s3.tfbackend (each environment needs its own remote state)"
settings="$(cd "$(dirname "$settings")" && pwd)/$environment"

# A backend file copied without changing `key` would point two environments at one state, and applying
# the second would replace the first.
state_of() { sed -n 's/#.*//; s/[[:space:]]//g; /^bucket=/p; /^key=/p; /^endpoints*=/p' "$1" | sort | tr '\n' ' '; }
[ "$(state_of "$settings.s3.tfbackend" | tr ' ' '\n' | grep -cE '^(bucket|key)=')" -eq 2 ] || die "$environment.s3.tfbackend must set bucket and key"
for other in "$here"/../environments/*/*.s3.tfbackend; do
  [ "$(cd "$(dirname "$other")" && pwd)/$(basename "$other")" != "$settings.s3.tfbackend" ] || continue
  [ "$(state_of "$other")" != "$(state_of "$settings.s3.tfbackend")" ] ||
    die "$other names the same bucket and key; every environment needs its own state"
done

cd "$here/$cloud"
# Terraform reads these for every environment, so one server's settings would leak into another.
for stray in terraform.tfvars terraform.tfvars.json *.auto.tfvars *.auto.tfvars.json; do
  [ ! -e "$stray" ] || die "move deploy/terraform/$cloud/$stray away first: Terraform would apply it to every environment"
done
# The configurations ship without a backend; an override file adds one without changing them.
printf 'terraform {\n  backend "s3" {}\n}\n' > backend_override.tf
# One working folder per environment: `init` for staging never repoints production.
TF_DATA_DIR=".terraform/env-$environment"
export TF_DATA_DIR
terraform init -input=false -reconfigure -backend-config="$settings.s3.tfbackend" >&2

case "$action" in
  deploy)
    plan="$(mktemp)"
    trap 'rm -f "$plan" "$plan.txt"' EXIT
    terraform plan -input=false -var-file="$settings.tfvars" -out="$plan" "$@"
    terraform show -no-color "$plan" > "$plan.txt" || die "could not read the plan back; nothing was applied"
    if grep -E '^ *# (aws_ebs_volume|google_compute_disk|digitalocean_volume)\.data .*(must|will) be (replaced|destroyed)' "$plan.txt"; then
      die "refusing: this plan deletes the data disk, and the documents on it"
    fi
    terraform apply -input=false "$plan"
    ;;
  plan|apply|destroy|refresh|import|console)
    exec terraform "$action" -var-file="$settings.tfvars" "$@" ;;
  *) exec terraform "$action" "$@" ;;
esac
