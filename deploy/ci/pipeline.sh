#!/bin/sh
# Write the Woodpecker pipeline that keeps one environment on a branch.
#
#   deploy/ci/pipeline.sh <aws|digitalocean> <environment> [folder of your repository]
#
# It reads deploy/environments/<cloud>/<environment>.ci in your repository (staging.ci.example lists
# the settings) and writes .woodpecker/deploy-<environment>.yml there. Run it again after a change of
# the .ci file. Without a folder, your repository is the one this script is in.
set -eu
usage() { sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }
die() { echo "pipeline.sh: $*" >&2; exit 1; }
[ $# -ge 2 ] && [ $# -le 3 ] || usage
cloud="$1"; environment="$2"
case "$cloud" in aws|digitalocean) ;; *) usage ;; esac
case "$environment" in ''|-*|*[!a-z0-9-]*) die "an environment name is lower-case letters, digits and dashes" ;; esac
here="$(cd "$(dirname "$0")/../.." && pwd -P)"
root="$(cd "${3:-$here}" && pwd -P)" || die "no folder $3"
name="deploy/environments/$cloud/$environment.ci"
settings="$root/$name"
[ -f "$settings" ] || die "no $name in $root"

source_repo=""; branch=""; image=""; update=schedule; schedule="0 3 * * *"
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in ''|'#'*) continue ;; esac
  value="${line#*=}"
  case "$line" in
    SOURCE=*) source_repo="$value" ;;
    BRANCH=*) branch="$value" ;;
    IMAGE=*) image="$value" ;;
    UPDATE=*) update="$value" ;;
    SCHEDULE=*) schedule="$value" ;;
    *) die "$name: not a setting: $line" ;;
  esac
done < "$settings"

# Every value goes into YAML and a shell, so only plain characters pass.
plain() { case "$1" in ''|*[!A-Za-z0-9._/:@~-]*) return 1 ;; esac; }
case "$source_repo" in
  self) ;;
  https://*@*) die "$name: SOURCE may not hold a user name or a token; it must be public" ;;
  https://?*) plain "$source_repo" || die "$name: SOURCE has a character a git URL does not need" ;;
  *) die "$name: SOURCE must be self or the https URL of a public git repository" ;;
esac
plain "$branch" && git check-ref-format "refs/heads/$branch" || die "$name: BRANCH must be the name of a branch"
case "$branch" in -*) die "$name: BRANCH must be the name of a branch" ;; esac
plain "$image" || die "$name: IMAGE must be an image name, such as docker.io/you/draftmesh"
case "$image" in *@*) die "$name: IMAGE may not have a digest" ;; esac
case "$image" in *[A-Z]*) die "$name: IMAGE must be lower-case" ;; esac
case "${image##*/}" in *:*) die "$name: IMAGE may not have a tag; every image is tagged with its commit" ;; esac
case "${image%%/*}" in "$image") die "$name: IMAGE must start with the registry, such as docker.io" ;; *.*|*:*) ;; *) die "$name: IMAGE must start with the registry, such as docker.io" ;; esac
case "$schedule" in ''|*[!A-Za-z0-9\ */,@-]*) die "$name: SCHEDULE must be a cron expression, such as 0 3 * * *" ;; esac

if [ "$source_repo" = self ]; then own="branch: \"$branch\""; else own="evaluate: 'CI_COMMIT_BRANCH == CI_REPO_DEFAULT_BRANCH'"; fi
# A push never deploys: Woodpecker cancels a running push pipeline when the next push arrives, and that
# would kill Terraform halfway through replacing the server. It leaves cron pipelines alone.
case "$update" in
  schedule) deploys="cron" ;;
  commit) deploys="cron"; schedule="@every 15m" ;;
  manual) deploys="" ;;
  *) die "$name: UPDATE must be schedule, commit or manual" ;;
esac
cron=""
[ "$deploys" != cron ] || cron="
  - event: cron
    cron: deploy-$environment"
events="deployment${deploys:+, $deploys}"

if [ -e "$root/.woodpecker/deploy.yml" ]; then
  die ".woodpecker/deploy.yml also deploys $environment when somebody presses Deploy; remove it first"
fi
old="$root/.woodpecker/deploy-$environment.yml"
moved=""; stale=""
if [ -e "$old" ]; then
  # The pipeline's file, its cron job and its secrets are named after the environment alone.
  case "$(head -n 1 "$old")" in
    "# Written by deploy/ci/pipeline.sh from $name. "*) ;;
    *) die ".woodpecker/deploy-$environment.yml is not from $name; give one of the two environments another name" ;;
  esac
  old_source="$(sed -n 's/^      SOURCE: "\(.*\)"$/\1/p' "$old")"
  old_branch="$(sed -n 's/^      BRANCH: "\(.*\)"$/\1/p' "$old")"
  [ "$old_source $old_branch" = "$source_repo $branch" ] || moved=1
  # The file is on the followed branch with self, and on the default branch with a URL.
  file=".woodpecker/deploy-$environment.yml"
  case "$old_source,$source_repo" in
    self,self) [ "$old_branch" = "$branch" ] || stale="Delete $file on the branch $old_branch." ;;
    self,*) stale="If $old_branch is not your repository's default branch, delete $file on $old_branch." ;;
    *,self) stale="If $branch is not your repository's default branch, delete $file on the default branch." ;;
  esac
fi

credentials() {
  [ "$cloud" != digitalocean ] || cat <<YAML
      DIGITALOCEAN_TOKEN:
        from_secret: ${environment}_digitalocean_token
YAML
  cat <<YAML
      AWS_ACCESS_KEY_ID:
        from_secret: ${environment}_state_access_key_id
      AWS_SECRET_ACCESS_KEY:
        from_secret: ${environment}_state_secret_access_key
      TF_VAR_extra_env:
        from_secret: ${environment}_extra_env
YAML
}

mkdir -p "$root/.woodpecker" "$root/scripts/ci"
[ "$root" = "$here" ] || cp -p "$here/scripts/ci/update.sh" "$root/scripts/ci/update.sh"
pipeline=".woodpecker/deploy-$environment.yml"
cat > "$root/$pipeline" <<YAML
# Written by deploy/ci/pipeline.sh from $name. Change that file and run the
# script again; do not edit this one.
when:
  - event: deployment
    evaluate: 'CI_PIPELINE_DEPLOY_TARGET == "$environment"'
  - event: push
    $own
  - event: manual
    $own$cron

# One update at a time.
concurrency:
  group: deploy-$environment
  limit: 1

steps:
  - name: fetch
    image: docker:29-cli@sha256:cc8dfc3346c62e18fef4a763004e6a4a09edbe23c2796b5a531bc416fea27439
    environment: &source
      SOURCE: "$source_repo"
      BRANCH: "$branch"
      IMAGE: "$image"
    commands:
      - scripts/ci/update.sh fetch

  - name: build
    image: node:24.11.0-trixie@sha256:a75ed9c7becfe811193585ef566d7b21e09141ad6377613e39236a1b22135a49
    privileged: true
    environment:
      <<: *source
      REGISTRY_USER:
        from_secret: registry_user
      REGISTRY_PASSWORD:
        from_secret: registry_password
    commands:
      - scripts/ci/update.sh build

  - name: check
    image: docker:29-cli@sha256:cc8dfc3346c62e18fef4a763004e6a4a09edbe23c2796b5a531bc416fea27439
    when:
      - event: [$events]
    environment: *source
    commands:
      - scripts/ci/update.sh check

  - name: deploy
    image: hashicorp/terraform:1.14@sha256:1d10ec4073f4ddbdf34a28540a3b9250852ab500cb1c53f68c8bd17d82f474d8
    when:
      - event: [$events]
    environment:
      <<: *source
      CLOUD: $cloud
      ENVIRONMENT: "$environment"
$(credentials)
    commands:
      - scripts/ci/update.sh deploy
YAML

for file in "$environment.tfvars" "$environment.s3.tfbackend"; do
  [ -f "$root/deploy/environments/$cloud/$file" ] || echo "Still missing: deploy/environments/$cloud/$file"
done
secrets="${environment}_state_access_key_id, ${environment}_state_secret_access_key, ${environment}_extra_env"
[ "$cloud" != digitalocean ] || secrets="${environment}_digitalocean_token, $secrets"
if [ "$source_repo" = self ]; then where="the branch $branch"; cron_branch="$branch"; else where="the default branch"; cron_branch="(the default)"; fi
cat <<TEXT
Wrote $pipeline. Commit it to $where of your repository, with
deploy/environments/$cloud/ and scripts/ci/update.sh. Then, in the repository's Woodpecker settings:

  Secrets, for the events push, manual, deployment${cron:+, cron}:  registry_user, registry_password
  Secrets, for the events $events:  $secrets
TEXT
[ -z "$cron" ] || cat <<TEXT
  Cron:  name deploy-$environment, branch $cron_branch, schedule $schedule (UTC unless you choose a time zone)
TEXT
[ -z "$moved" ] || cat <<TEXT

This environment followed something else before. Do not press Deploy on a pipeline from before the change.
TEXT
[ -z "$stale" ] || echo "$stale"
[ -z "$moved" ] || [ -z "$cron" ] || echo "Give the cron job the branch above."
echo "  Turn on \"Allow deployments\" and Trusted > Security."
