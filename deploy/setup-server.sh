#!/bin/bash
# Prepares a server once, as root, from this folder: setup-server.sh <site host> <deploy public key file>
# Safe to run again after changing a file here. Needs node 22, nginx, sudo and curl; asks for nothing.
set -euo pipefail
host="$1"; key="$(cat "$2")"
[[ "$host" =~ ^[a-z0-9.-]+$ ]] && [[ "$key" =~ ^ssh-ed25519\ [A-Za-z0-9+/=]+ ]] || { echo "Usage: setup-server.sh <site host> <public key file>"; exit 2; }
here="$(cd "$(dirname "$0")" && pwd)"

id tradely >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/tradely tradely
usermod --shell /bin/bash tradely # the deploy key runs one fixed command through it; there is no password
install -d -o tradely -g tradely -m 750 /var/www/tradely /var/www/tradely/releases /var/www/tradely/shared /var/www/tradely/shared/data /var/www/tradely/shared/backups
env=/var/www/tradely/shared/.env
[ -f "$env" ] || printf 'PORT=4600\nPUBLIC_URL=https://%s\nLIVE_TRADING_ENABLED=false\n' "$host" > "$env"
chown tradely:tradely "$env"; chmod 600 "$env"
[ -s /var/www/tradely/shared/data/site-login.json ] || { echo "Create the site's password first, see docs/DEPLOY.md"; exit 3; }

install -o root -g root -m 755 "$here/deploy.sh" /usr/local/bin/tradely-deploy
install -o root -g root -m 644 "$here/tradely.service" /etc/systemd/system/tradely.service
echo 'tradely ALL=(root) NOPASSWD: /usr/bin/systemctl restart tradely.service' > /etc/sudoers.d/tradely
chmod 440 /etc/sudoers.d/tradely; visudo -cf /etc/sudoers.d/tradely >/dev/null

# this key can only run a deploy: no shell, no port forwarding, no file copies
install -d -o tradely -g tradely -m 700 /var/lib/tradely/.ssh
echo "restrict,command=\"/usr/local/bin/tradely-deploy\" $key" > /var/lib/tradely/.ssh/authorized_keys
chown tradely:tradely /var/lib/tradely/.ssh/authorized_keys; chmod 600 /var/lib/tradely/.ssh/authorized_keys

sed "s/SITE_HOST/$host/" "$here/nginx.conf" > /etc/nginx/sites-available/tradely
ln -sfn /etc/nginx/sites-available/tradely /etc/nginx/sites-enabled/tradely
nginx -t 2>&1 && systemctl reload nginx
systemctl daemon-reload; systemctl enable tradely.service >/dev/null 2>&1
echo "Ready for the first deploy"
