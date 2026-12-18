#!/usr/bin/env bash
# Install (or update) metabolism as a systemd-managed compose stack.
#   sudo ./deploy/install.sh
#
# 1. Builds the server image (metabolism-server:local) from this checkout.
# 2. Writes /opt/metabolism/{compose.yaml,backup/}; creates /opt/metabolism/.env
#    on first run (random DB and admin passwords) and on later runs only
#    appends settings that are new in .env.example.
# 3. Creates the data, backup and dataset-cache directories.
# 4. Installs the nginx site and /etc/systemd/system/metabolism.service, then
#    enables and (re)starts it.
# Safe to re-run after pulling changes.
set -euo pipefail

[[ $EUID -eq 0 ]] || { echo "Run with sudo." >&2; exit 1; }

src="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$src/.." && pwd)"
dest=/opt/metabolism
unit=/etc/systemd/system/metabolism.service
randpw() { tr -dc 'A-Za-z0-9' </dev/urandom | head -c "$1" || true; }

echo "==> Building image from $repo"
sha="$(git -C "$repo" rev-parse HEAD 2>/dev/null || echo unknown)"
if ! git -C "$repo" diff --quiet HEAD 2>/dev/null; then sha="$sha-dirty"; fi
docker build -f "$repo/deploy/docker/server.Dockerfile" --build-arg "GIT_SHA=$sha" -t metabolism-server:local "$repo"

echo "==> Writing $dest"
install -d -m 755 "$dest" "$dest/backup"
install -m 644 "$src/compose.yaml" "$dest/compose.yaml"
install -m 644 "$src/backup/backup.sh" "$dest/backup/backup.sh"
install -m 644 "$src/.env.example" "$dest/.env.example"
rm -rf "$dest/stub" # placeholder server from before the real one existed

new_admin_pw=""
if [[ ! -f $dest/.env ]]; then
  new_admin_pw="$(randpw 20)"
  sed -e "s/^DB_PASSWORD=.*/DB_PASSWORD=$(randpw 32)/" -e "s/^BOOTSTRAP_PASSWORD=.*/BOOTSTRAP_PASSWORD=$new_admin_pw/" "$src/.env.example" > "$dest/.env"
  chmod 600 "$dest/.env"
  echo "Created $dest/.env with random passwords."
else
  # Append keys that .env.example has and .env lacks; never touch existing values.
  added=()
  while IFS= read -r line; do
    [[ $line =~ ^([A-Z_][A-Z0-9_]*)= ]] || continue
    key="${BASH_REMATCH[1]}"
    grep -q "^$key=" "$dest/.env" && continue
    if [[ $key == BOOTSTRAP_PASSWORD ]]; then new_admin_pw="$(randpw 20)"; line="BOOTSTRAP_PASSWORD=$new_admin_pw"; fi
    printf '%s\n' "$line" >> "$dest/.env"
    added+=("$key")
  done < "$src/.env.example"
  if ((${#added[@]})); then echo "Added to $dest/.env: ${added[*]}"; else echo "Keeping existing $dest/.env."; fi
fi

# Read the settings we need from .env without sourcing it.
getenv() { sed -n "s/^$1=//p" "$dest/.env" | tail -n1; }
data="$(getenv DB_DATA_LOCATION)"
uid="$(getenv APP_UID)"; uid="${uid:-1000}"
gid="$(getenv APP_GID)"; gid="${gid:-1000}"
backups="$(getenv BACKUP_LOCATION)"; backups="${backups:-/yotta/storage/metabolism/backups}"
cache="$(getenv DATASETS_CACHE_LOCATION)"; cache="${cache:-/yotta/metabolism/datasets}"
[[ -n $data ]] || { echo "DB_DATA_LOCATION is empty in $dest/.env" >&2; exit 1; }

install -d -m 700 -o "$uid" -g "$gid" "$data"
install -d -m 755 -o "$uid" -g "$gid" "$cache"
# Create the parent (e.g. /yotta/storage/metabolism) too, owned by the user.
install -d -m 755 -o "$uid" -g "$gid" "$(dirname "$backups")"
install -d -m 755 -o "$uid" -g "$gid" "$backups"

echo "==> nginx"
install -m 644 "$src/nginx/metabolism" /etc/nginx/sites-available/metabolism
ln -sfn /etc/nginx/sites-available/metabolism /etc/nginx/sites-enabled/metabolism
if nginx -t; then
  systemctl reload nginx
else
  rm -f /etc/nginx/sites-enabled/metabolism
  echo "nginx -t failed; disabled the metabolism site and left nginx as it was." >&2
  exit 1
fi

echo "==> systemd"
install -m 644 "$src/systemd/metabolism.service" "$unit"
systemctl daemon-reload
systemctl enable metabolism.service
# restart, not start: oneshot+RemainAfterExit won't re-run `up` otherwise.
systemctl restart metabolism.service

echo
systemctl --no-pager --lines=0 status metabolism.service || true
(cd "$dest" && docker compose ps)
echo
echo "Web: $(getenv PUBLIC_URL)   MCP connector URL: $(getenv PUBLIC_URL)/mcp"
if [[ -n $new_admin_pw ]]; then
  echo "First sign-in: @$(getenv BOOTSTRAP_HANDLE) / $new_admin_pw  (stored in $dest/.env; change it under Settings)"
fi
echo "The USDA and Compendium datasets import in the background on first start: docker logs -f metabolism_server"
