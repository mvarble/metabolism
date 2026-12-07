#!/bin/sh
# Nightly pg_dump loop for the compose "backup" service.
# Restore: pg_restore --clean --if-exists -d metabolism /backups/metabolism-<stamp>.dump
set -eu
dump() {
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  pg_dump --format=custom --file="/backups/metabolism-$stamp.dump.partial"
  mv "/backups/metabolism-$stamp.dump.partial" "/backups/metabolism-$stamp.dump"
  find /backups -name 'metabolism-*.dump' -mtime +"$BACKUP_KEEP_DAYS" -delete
  echo "backup: wrote metabolism-$stamp.dump"
}
[ "${1:-}" = "--once" ] && { dump; exit 0; }
while :; do
  now=$(date -u +%s)
  next=$(date -u -d "today ${BACKUP_HOUR}:00" +%s)
  [ "$next" -le "$now" ] && next=$((next + 86400))
  sleep $((next - now))
  dump || echo "backup: FAILED" >&2
done
