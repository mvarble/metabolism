#!/usr/bin/env bash
# Nightly pg_dump into /backups (BACKUP_LOCATION on the host, which restic
# backs up). Runs inside the postgres:18 image, as a long-lived loop.
#   BACKUP_TIME  local time of day to dump (default 02:00, uses TZ)
#   BACKUP_KEEP  number of dumps to keep (default 14)
# Also dumps right away on start if no dump is younger than 24h, so a host
# that was off at BACKUP_TIME doesn't skip a day.
set -euo pipefail

dir=/backups
time_of_day="${BACKUP_TIME:-02:00}"
keep="${BACKUP_KEEP:-14}"

log() { echo "$(date -Is) $*"; }

dump() {
  local name="metabolism-db-$(date +%Y%m%dT%H%M%S)-pg${PG_MAJOR}.dump"
  log "dumping to $name"
  # Write to a temp name first so restic never sees a half-written dump.
  if pg_dump -Fc -f "$dir/.$name.tmp"; then
    mv "$dir/.$name.tmp" "$dir/$name"
    log "done ($(du -h "$dir/$name" | cut -f1))"
  else
    rm -f "$dir/.$name.tmp"
    log "pg_dump FAILED"
    return 0
  fi
  # Prune oldest beyond $keep.
  ls -1 "$dir"/metabolism-db-*.dump 2>/dev/null | sort | head -n "-$keep" | xargs -r rm -f --
}

until pg_isready -q; do sleep 5; done

if [[ -z "$(find "$dir" -maxdepth 1 -name 'metabolism-db-*.dump' -mmin -1440 -print -quit)" ]]; then
  dump
fi

while true; do
  now=$(date +%s)
  next=$(date -d "today $time_of_day" +%s)
  (( next <= now )) && next=$(date -d "tomorrow $time_of_day" +%s)
  log "next dump at $(date -d "@$next" -Is)"
  sleep $(( next - now )) & wait $!
  dump
done
