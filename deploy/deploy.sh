#!/bin/bash
# Installs one version of the site. Installed on the server as /usr/local/bin/tradely-deploy (owned by root) and started
# only by the deploy key: the version's files come in as a tar.gz, its commit id as the ssh command.
# Prints nothing private: the output is shown in the GitHub Actions log.
set -euo pipefail
umask 027
cd /var/www/tradely
sha="${SSH_ORIGINAL_COMMAND:-${1:-}}"
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "Refused: expected a commit id"; exit 2; }
exec 9>shared/.deploy.lock
flock -w 300 9 || { echo "Another deploy is still running"; exit 3; }

new="releases/$(date -u +%Y%m%d%H%M%S)-${sha:0:7}"
old="$(readlink current || true)"
live=
trap '[ -n "$live" ] || rm -rf "$new"' EXIT
mkdir -p "$new"
tar -xzf - -C "$new" --no-same-owner
[ -f "$new/src/index.js" ] && [ -f "$new/package-lock.json" ] || { echo "Refused: this is not the site"; exit 4; }

# settings and data stay in shared/, outside every version
cp -r "$new/data/." shared/data/
rm -r "$new/data"
ln -s /var/www/tradely/shared/data "$new/data"
ln -s /var/www/tradely/shared/.env "$new/.env"

echo "Installing packages"
if [ -n "$old" ] && [ -d "$old/node_modules" ] && cmp -s "$old/package-lock.json" "$new/package-lock.json"; then
  cp -al "$old/node_modules" "$new/node_modules" # same packages: hard links, no download
else
  (cd "$new" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error)
fi

(cd "$new" && node --disable-warning=ExperimentalWarning scripts/migrate-db.js data/tredye-alerts.db /var/www/tradely/shared/backups)

activate() {
  ln -sfn "$1" current.next
  mv -T current.next current
  sudo -n /usr/bin/systemctl restart tradely.service
  for _ in $(seq 45); do
    sleep 1
    # the version that answers must be the one just started
    if curl -fsS -m 5 http://127.0.0.1:4600/api/health 2>/dev/null | grep -q '"ok":true'; then return 0; fi
    # versions from before the login page have no health address
    if curl -fsS -m 5 http://127.0.0.1:4600/api/radar/status 2>/dev/null | grep -q '"total"'; then return 0; fi
  done
  return 1
}

echo "Starting ${sha:0:7}"
if ! activate "$new"; then
  if [ -n "$old" ] && [ -d "$old" ]; then
    if activate "$old"; then echo "FAILED: the new version did not start. The previous one is back online."; else echo "FAILED: neither version starts. Look at: journalctl -u tradely"; fi
  else
    live=1
    echo "FAILED: the site did not start. Look at: journalctl -u tradely"
  fi
  exit 1
fi
live=1
ls -1d releases/*/ | sort | head -n -3 | while read -r r; do
  [ "${r%/}" = "$(readlink current)" ] || rm -rf "$r"
done
echo "Deployed ${sha:0:7}"
