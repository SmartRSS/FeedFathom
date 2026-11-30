#!/usr/bin/env bash
set -euo pipefail
directory="${RUNNER_TEMP:?}/background"
command=$1
shift

case "$command" in
  start)
    name=$1
    shift
    mkdir -p "$directory"
    # shellcheck disable=SC2016 # Expanded by the inner bash, not here.
    nohup bash -c '"$@" > "$0.log" 2>&1; printf "%s\n" "$?" > "$0.tmp"; mv "$0.tmp" "$0.rc"' \
      "$directory/$name" "$@" > /dev/null 2>&1 &
    ;;
  wait)
    deadline=$((SECONDS + ${CI_BACKGROUND_TIMEOUT:-900}))
    status=0
    for name in "$@"; do
      until [[ -f "$directory/$name.rc" ]]; do
        if ((SECONDS >= deadline)); then
          printf '%s did not finish in time\n' "$name" >&2
          exit 124
        fi
        sleep 0.2
      done
      printf '::group::%s\n' "$name"
      cat "$directory/$name.log"
      printf '::endgroup::\n'
      code=$(< "$directory/$name.rc")
      if ((code != 0)); then
        printf '::error::%s failed with exit code %s\n' "$name" "$code"
        status=$code
      fi
    done
    exit "$status"
    ;;
  *)
    printf 'usage: %s start NAME COMMAND... | wait NAME...\n' "$0" >&2
    exit 64
    ;;
esac
