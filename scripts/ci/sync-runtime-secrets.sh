#!/usr/bin/env bash
# Write the app's runtime secrets from the environment into SSM SecureString
# parameters under <prefix> (CR1-backend-deployability-07). Run by
# .github/workflows/sync-runtime-secrets.yml, which maps each name below from
# the same-named secret of the chosen GitHub environment.
#
#   REQUIRED_NAMES  the four the app refuses to boot without (production
#                   requirements in infra/lib/frontend-runtime-config.ts): an
#                   empty one fails the job.
#   OPTIONAL_NAMES  the rest of FRONTEND_SSM_RUNTIME_SECRET_NAMES plus
#                   APNS_SSM_RUNTIME_NAMES (the APNS_* names push-service.ts and
#                   the reminder cron read): an empty one is a warning, "not
#                   synced", and any parameter already in SSM is left unchanged.
#
# Both lists are pinned to those TypeScript sources by
# infra/lib/runtime-secrets-sync.test.ts. Values go straight from the
# environment to `aws ssm put-parameter`; they are never printed.
#
# Usage: sync-runtime-secrets.sh /chapterflow/<env>
set -euo pipefail

REQUIRED_NAMES=(
  BOOK_STRIPE_SECRET_KEY
  BOOK_STRIPE_WEBHOOK_SECRET
  ANTHROPIC_API_KEY
  AUTH_STATE_SECRET
)
OPTIONAL_NAMES=(
  ELEVENLABS_API_KEY
  APNS_KEY_ID
  APNS_TEAM_ID
  APNS_AUTH_KEY
  APNS_BUNDLE_ID
  APNS_HOST
)

prefix="${1:-}"
if [[ ! "$prefix" =~ ^/chapterflow/[a-z0-9-]+$ ]]; then
  echo "::error::usage: sync-runtime-secrets.sh /chapterflow/<env>" >&2
  exit 2
fi

is_blank() {
  [[ -z "${1//[[:space:]]/}" ]]
}

put() {
  local name="$1"
  aws ssm put-parameter \
    --name "${prefix}/${name}" \
    --type SecureString \
    --overwrite \
    --value "${!name}" > /dev/null
  echo "synced ${prefix}/${name}"
}

fail=0
for name in "${REQUIRED_NAMES[@]}"; do
  if is_blank "${!name:-}"; then
    echo "::error::${name} is empty in this environment; set the ${name} secret before syncing"
    fail=1
    continue
  fi
  put "$name"
done

for name in "${OPTIONAL_NAMES[@]}"; do
  if is_blank "${!name:-}"; then
    echo "::warning::${name} is empty in this environment: not synced (optional; any existing ${prefix}/${name} parameter is left unchanged)"
    continue
  fi
  put "$name"
done

exit "$fail"
