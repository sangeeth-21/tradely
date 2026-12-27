# Deploying Tradely

Every push to `main` runs all the tests on GitHub and, only if they pass, puts that version on the server (`.github/workflows/deploy.yml`). Pull requests are tested but never deployed.

## What a deploy does

1. GitHub sends the committed files over SSH. Its key can run `/usr/local/bin/tradely-deploy` and nothing else.
2. The server unpacks them into a new folder under `/var/www/tradely/releases` and installs the packages.
3. It backs up the database to `shared/backups` (the last 14 are kept) and updates its tables (`npm run migrate`).
4. It switches `current` to the new version, restarts the site and waits for it to answer. If it does not, the previous version is put back and the deploy is marked failed.

| On the server | What it is |
| --- | --- |
| `/var/www/tradely/current` | The version that is running |
| `/var/www/tradely/releases` | The last 3 versions |
| `/var/www/tradely/shared/data` | Database, Zerodha login, the site's own login and saved prices. A deploy never replaces them |
| `/var/www/tradely/shared/.env` | Settings and keys. Never in Git |

## Everyday commands, on the server as root

```bash
systemctl status tradely          # is it running
journalctl -u tradely -n 100      # its log
systemctl restart tradely
cd /var/www/tradely/current && runuser -u tradely -- npm run set-password && systemctl restart tradely   # a new password
```

To deploy the same version again: GitHub → Actions → Test and deploy → Run workflow. To go back to an older version, revert the commit and push.

## Setting up a server

Run `npm run set-password` in a copy of the project and put the `data/site-login.json` it makes in `/var/www/tradely/shared/data`, owned by `tradely` with mode 600 (the first run of the script below makes the folder and then stops to ask for it). Copy `deploy/` to the server and run `setup-server.sh <site host> <deploy public key file>` as root. Run it again after changing a file in `deploy/`: a normal deploy does not change the server's own files.

GitHub needs four Actions secrets: `DEPLOY_SSH_KEY` (private key), `DEPLOY_KNOWN_HOSTS` (the server's host key line), `DEPLOY_TARGET` (`tradely@server`) and `DEPLOY_PORT`.

The site asks for its password on its own login page and refuses to start with `PUBLIC_URL` set and no password. Five wrong tries block a visitor for 15 minutes. A new password logs every device out. Claude is connected from Settings with “Log in with Claude”. Trading uses real money, and only with `LIVE_TRADING_ENABLED=true` in the server's `.env`; new servers start with `false`.
