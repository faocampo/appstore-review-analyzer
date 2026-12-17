#!/bin/sh
# Promotes a release to one environment by committing to the GitOps
# repository that Argo CD watches (ADR 0008). Run by the deploy-* jobs in
# .gitlab-ci.yml; needs git and yq (mikefarah v4).
#
#   gitops-promote.sh <environment> <chart-version> <image-digest> <image-tag>
#
# Environment: GITOPS_REPO_URL (https), GITOPS_TOKEN (project access token
# with write_repository on that repository only), CI_PIPELINE_URL.
set -eu

env="$1"
chart_version="$2"
digest="$3"
tag="$4"

case "$env" in staging|production) ;; *) echo "unknown environment: $env" >&2; exit 2 ;; esac
case "$digest" in sha256:*) ;; *) echo "image digest must be sha256:..., got '$digest'" >&2; exit 2 ;; esac
[ -n "$chart_version" ] || { echo "chart version is empty" >&2; exit 2; }

workdir="$(mktemp -d)"
trap 'rm -rf "$workdir"' EXIT
case "$GITOPS_REPO_URL" in
  https://*) remote="https://oauth2:${GITOPS_TOKEN}@${GITOPS_REPO_URL#https://}" ;;
  *) remote="$GITOPS_REPO_URL" ;; # local path, for testing the script
esac
git clone --quiet --depth 20 "$remote" "$workdir"
cd "$workdir"
branch="$(git rev-parse --abbrev-ref HEAD)"

app="apps/reviewsignal-$env.yaml"
release="environments/$env/release.yaml"
[ -f "$app" ] || { echo "$app not found in the GitOps repository" >&2; exit 1; }

# Chart version on the chart source; image pinned by digest (the tag is informational).
CHART_VERSION="$chart_version" yq -i '(.spec.sources[] | select(.chart == "reviewsignal")).targetRevision = strenv(CHART_VERSION)' "$app"
mkdir -p "environments/$env"
DIGEST="$digest" TAG="$tag" yq -n '.image.digest = strenv(DIGEST) | .image.tag = strenv(TAG)' > "$release"

git config user.name "ReviewSignal CI"
git config user.email "reviewsignal-ci@noreply.invalid"
git add "$app" "$release"
if git diff --cached --quiet; then
  echo "$env already at chart $chart_version, image $digest"
  exit 0
fi
git commit --quiet -m "reviewsignal $env: $tag (chart $chart_version)" -m "Image: $digest" -m "Pipeline: ${CI_PIPELINE_URL:-manual}"

for attempt in 1 2 3; do
  if git push --quiet origin HEAD; then
    echo "promoted $env to chart $chart_version, image $digest"
    exit 0
  fi
  echo "push rejected (attempt $attempt); rebasing" >&2
  git fetch --quiet --depth 20 origin "$branch"
  git rebase --quiet "origin/$branch"
done
echo "could not push the promotion commit" >&2
exit 1
