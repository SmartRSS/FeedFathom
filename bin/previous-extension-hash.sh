#!/usr/bin/env bash
set -euo pipefail

output_file=$1
previous_tag=""
page=1

while [[ -z "$previous_tag" ]]; do
  releases=$(gh api "repos/${GITHUB_REPOSITORY}/releases?per_page=100&page=${page}")
  if [[ "$(jq length <<< "$releases")" -eq 0 ]]; then
    break
  fi
  previous_tag=$(jq -r '[.[]
         | select((.draft or .prerelease) | not)
         | select([.assets[].name] | index("extension-content-hash.txt"))]
        | first | .tag_name // empty' <<< "$releases")
  page=$((page + 1))
done

previous_hash=""
if [[ -n "$previous_tag" ]]; then
  previous_hash=$(gh release download "$previous_tag" --pattern extension-content-hash.txt --output - | tr -d '[:space:]')
  printf 'Comparing against %s\n' "$previous_tag"
fi

printf '%s' "$previous_hash" > "$output_file"
