#!/bin/sh
set -eu

tla_version=1.7.4
tla_sha256=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88

root=$(cd "$(dirname "$0")/.." && pwd)
work="$root/.cache/model-check"
jar="$work/tla2tools-$tla_version.jar"
mkdir -p "$work"

if ! echo "$tla_sha256  $jar" | sha256sum --check --status 2>/dev/null; then
  curl --fail --silent --show-error --location --output "$jar.part" \
    "https://github.com/tlaplus/tlaplus/releases/download/v$tla_version/tla2tools.jar"
  echo "$tla_sha256  $jar.part" | sha256sum --check --quiet
  mv "$jar.part" "$jar"
fi

model_dir="$root/src/features/feeds/__tests__/source-enqueue-model"

report_failure() {
  {
    echo "FAIL  $config was expected to $1 (TLC exit $status, log $log)"
    grep '^Error:' "$log" || true
    tail -n 40 "$log"
  } >"$out"
  return 1
}

run_check() {
  config=$1
  expected=$2
  log="$work/$config.log"
  out="$work/$config.out"
  tmp="$work/tmp/$config"
  mkdir -p "$tmp"
  status=0
  (cd "$model_dir" && java -XX:+UseParallelGC -Djava.io.tmpdir="$tmp" -cp "$jar" tlc2.TLC \
    -workers 1 -metadir "$work/states/$config" \
    -config "$config.cfg" SourceEnqueue.tla) >"$log" 2>&1 || status=$?
  states=$(grep -o '^[0-9]* states generated, [0-9]* distinct states found' "$log" | sed 's/.*, //' || true)
  if [ "$expected" = pass ]; then
    if [ "$status" -eq 0 ] && grep -q 'No error has been found' "$log"; then
      echo "ok    $config passes ($states)" >"$out"
      return 0
    fi
    report_failure pass
  elif [ "$status" -eq 12 ] && grep -q "Invariant $expected is violated" "$log"; then
    echo "ok    $config violates $expected as expected (log $log)" >"$out"
  else
    report_failure "violate $expected"
  fi
}

pids=""
configs=""

spawn_check() {
  configs="$configs $1"
  run_check "$1" "$2" &
  pids="$pids $!"
}

spawn_check current pass
for replay in issue-813 d1a82e4d issue-845 issue-847 issue-1196 issue-1197; do
  spawn_check "replay-$replay" RefreshAnsweredBeforeIdle
done

failed=0
for pid in $pids; do
  if ! wait "$pid"; then
    failed=1
  fi
done

for config in $configs; do
  cat "$work/$config.out"
done

exit "$failed"
