#!/bin/sh
set -eu
dir=$(mktemp -d /tmp/modkh-pg.XXXXXXXX)
trap 'pg_ctl -D "$dir/data" -m fast stop >/dev/null 2>&1 || true; rm -rf "$dir"' EXIT
initdb --no-locale -A trust -D "$dir/data" >/dev/null
pg_ctl -D "$dir/data" -o "-k $dir -h ''" -l "$dir/server.log" -w start
printf '[modkh_test]\nhost=%s\ndbname=postgres\n' "$dir" > "$dir/service"
export PGSERVICEFILE="$dir/service" MODKH_PG_TEST=1
if [ "${1:-}" = "--all" ]; then
  mkdir -m 700 "$dir/modkh-home"
  MODKH_HOME="$dir/modkh-home" npm test
else
  node --test test/policy.queue.test.ts
fi
