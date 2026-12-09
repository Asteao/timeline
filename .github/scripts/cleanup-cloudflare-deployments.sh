#!/usr/bin/env bash
# Delete Cloudflare Pages deployments older than RETENTION_DAYS,
# except the live production deployment.
#
# The live production deployment is the project's canonical
# deployment — the one serving the production domain. Everything
# else older than the retention is deleted, including older
# production deployments (previous pushes to main) and old preview
# deployments. Cloudflare itself refuses to delete the live
# production deployment, and the latest deployment for a branch is
# also protected, so a delete can fail for an old deployment; those
# failures are logged as warnings and the script carries on.
#
# Required environment variables:
#   CLOUDFLARE_API_TOKEN     API token with the Cloudflare Pages
#                            permission set to Edit.
#   CLOUDFLARE_ACCOUNT_ID    Cloudflare account ID.
#   CLOUDFLARE_PROJECT_NAME  Pages project name (e.g. timeline-8x8).
# Optional:
#   RETENTION_DAYS  Deployments older than this are deleted (default 2).
#   DRY_RUN         Set to "true" to list what would be deleted
#                   without deleting anything.
#
# Run by the GitHub Action in
# .github/workflows/cleanup-cloudflare-deployments.yml. It can also
# be run locally with the variables above set.
set -euo pipefail

: "${CLOUDFLARE_API_TOKEN:?CLOUDFLARE_API_TOKEN is not set}"
: "${CLOUDFLARE_ACCOUNT_ID:?CLOUDFLARE_ACCOUNT_ID is not set}"
: "${CLOUDFLARE_PROJECT_NAME:?CLOUDFLARE_PROJECT_NAME is not set}"
RETENTION_DAYS="${RETENTION_DAYS:-2}"
DRY_RUN="${DRY_RUN:-false}"

API_BASE="https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/pages/projects/${CLOUDFLARE_PROJECT_NAME}"
AUTH_HEADER="Authorization: Bearer ${CLOUDFLARE_API_TOKEN}"

cutoff_epoch=$(date -u -d "-${RETENTION_DAYS} days" +%s)
echo "Retention: ${RETENTION_DAYS} days; deleting deployments created before $(date -u -d "@${cutoff_epoch}" +%Y-%m-%dT%H:%M:%SZ)"
if [ "$DRY_RUN" = "true" ]; then
  echo "Dry run: nothing will be deleted."
fi

# The live production deployment — never delete this. It is the
# project's canonical deployment, the one serving the production
# domain. If the API does not return one, fall back to the newest
# production deployment from the list (computed below).
live_id=$(curl -sS --fail -H "$AUTH_HEADER" "$API_BASE" | jq -r '.result.canonical_deployment.id // empty')
if [ -n "$live_id" ]; then
  echo "Live production deployment: ${live_id}"
else
  echo "No canonical deployment returned; will use the newest production deployment instead."
fi

# Fetch every deployment, page by page, into a newline-delimited
# JSON file (one deployment object per line).
workdir=$(mktemp -d)
trap 'rm -rf "$workdir"' EXIT
deployments_file="$workdir/deployments.ndjson"
: > "$deployments_file"

page=1
total_pages=1
while [ "$page" -le "$total_pages" ]; do
  response=$(curl -sS --fail -H "$AUTH_HEADER" "${API_BASE}/deployments?page=${page}&per_page=25")
  total_pages=$(printf '%s' "$response" | jq -r '.result_info.total_pages // 1')
  printf '%s' "$response" | jq -c '.result[]' >> "$deployments_file"
  page=$((page + 1))
done

total=$(wc -l < "$deployments_file")
echo "Found ${total} deployment(s)."

# Fall back to the newest production deployment if the project
# endpoint did not give a canonical one.
if [ -z "$live_id" ]; then
  live_id=$(jq -s -r 'map(select(.environment == "production")) | max_by(.created_on) | .id // empty' "$deployments_file")
  if [ -n "$live_id" ]; then
    echo "Live production deployment (newest production): ${live_id}"
  else
    echo "WARNING: no production deployment found; nothing is protected except by Cloudflare itself."
  fi
fi

deleted=0
skipped_live=0
skipped_recent=0
failed=0

while IFS= read -r deployment; do
  id=$(printf '%s' "$deployment" | jq -r '.id')
  created_on=$(printf '%s' "$deployment" | jq -r '.created_on')
  environment=$(printf '%s' "$deployment" | jq -r '.environment')
  branch=$(printf '%s' "$deployment" | jq -r '.deployment_trigger.metadata.branch // empty')
  url=$(printf '%s' "$deployment" | jq -r '.url // empty')
  created_epoch=$(date -u -d "$created_on" +%s)

  label="${id} (${environment}${branch:+, branch ${branch}}${url:+, ${url}}, created ${created_on})"

  if [ "$id" = "$live_id" ]; then
    echo "SKIP (live production): ${label}"
    skipped_live=$((skipped_live + 1))
    continue
  fi
  if [ "$created_epoch" -ge "$cutoff_epoch" ]; then
    echo "SKIP (newer than ${RETENTION_DAYS} days): ${label}"
    skipped_recent=$((skipped_recent + 1))
    continue
  fi

  if [ "$DRY_RUN" = "true" ]; then
    echo "WOULD DELETE: ${label}"
    deleted=$((deleted + 1))
    continue
  fi

  # force=true also deletes a preview deployment that still has an
  # active alias (i.e. it is the latest for its branch).
  delete_response=$(curl -sS -H "$AUTH_HEADER" -X DELETE "${API_BASE}/deployments/${id}?force=true" -w $'\n%{http_code}')
  http_code=$(printf '%s' "$delete_response" | tail -n 1)
  body=$(printf '%s' "$delete_response" | sed '$d')
  if [ "$http_code" = "200" ]; then
    echo "DELETED: ${label}"
    deleted=$((deleted + 1))
  else
    error=$(printf '%s' "$body" | jq -r '.errors[0].message // .errors // "unknown error"')
    echo "FAILED to delete ${label}: HTTP ${http_code} — ${error}"
    failed=$((failed + 1))
  fi
done < "$deployments_file"

echo "Done. Deleted: ${deleted}. Skipped (live production): ${skipped_live}. Skipped (newer than ${RETENTION_DAYS} days): ${skipped_recent}. Failed: ${failed}."
