#!/usr/bin/env bash
set -euo pipefail

timestamp=${RELEASE_TIMESTAMP:-}
if [[ -z "$timestamp" && -n "${GITHUB_REPOSITORY:-}" && -n "${GITHUB_RUN_ID:-}" ]]; then
  timestamp=$(gh api "repos/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}" --jq .run_started_at)
fi

if [[ -n "$timestamp" ]]; then
  read -r year doy hour minute second < <(date -u -d "$timestamp" '+%Y %j %H %M %S')
else
  read -r year doy hour minute second < <(date -u '+%Y %j %H %M %S')
fi

year_field=$((10#$year - 1900))
doy_field=$((10#$doy + 100))
minute_of_day_field=$((10#$hour * 60 + 10#$minute + 1000))
second_field=$((10#$second + 10))
printf '%s.%s.%s.%s\n' "$year_field" "$doy_field" "$minute_of_day_field" "$second_field"
