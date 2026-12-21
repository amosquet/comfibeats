#!/bin/bash

# Comfi Beats Update Script
# Pulls latest fast-forward changes, installs locked dependencies, enforces least-privilege
# permissions (code root-owned, data dirs comfibeats-owned, .env 640), and restarts the service.

set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
    echo "Error: update_comfibeats.sh must be run as root (e.g. sudo ./update_comfibeats.sh)." >&2
    exit 1
fi

APP_DIR="${APP_DIR:-/opt/comfibeats}"
SERVICE_USER="comfibeats"
SERVICE_GROUP="comfibeats"
BUN_BIN="$(command -v bun || true)"

if [ -z "$BUN_BIN" ]; then
    echo "Error: bun was not found in PATH." >&2
    exit 1
fi

echo "🚀 Starting Comfi Beats update..."

cd "$APP_DIR"

# 1. Pull latest changes (fast-forward only)
echo "📥 Pulling latest changes from GitHub..."
git pull --ff-only

# 2. Ensure runtime data directories exist
mkdir -p "$APP_DIR/playlists" "$APP_DIR/audio" "$APP_DIR/data"

# 3. Sync dependencies and deploy slash commands
echo "📦 Syncing environment with bun..."
"$BUN_BIN" install --frozen-lockfile

if [ -f "$APP_DIR/.env" ]; then
    echo "🚀 Deploying slash commands..."
    GUILD_SETTINGS_PATH="$APP_DIR/data/guild_settings.json" "$BUN_BIN" deploy-commands.js
fi

# 4. Enforce least-privilege ownership and permissions
echo "🔒 Enforcing least-privilege permissions..."
chown -R root:"$SERVICE_GROUP" "$APP_DIR"
find "$APP_DIR" -maxdepth 1 -type f ! -name '.env' ! -name 'guild_settings.json' -exec chmod 644 {} +
chmod 755 "$APP_DIR"
find "$APP_DIR/commands" "$APP_DIR/events" "$APP_DIR/structures" "$APP_DIR/utils" "$APP_DIR/scripts" -type d -exec chmod 755 {} + 2>/dev/null || true
find "$APP_DIR/commands" "$APP_DIR/events" "$APP_DIR/structures" "$APP_DIR/utils" "$APP_DIR/scripts" -type f -exec chmod 644 {} + 2>/dev/null || true
[ -f "$APP_DIR/setup_service.sh" ] && chmod 750 "$APP_DIR/setup_service.sh"
[ -f "$APP_DIR/update_comfibeats.sh" ] && chmod 750 "$APP_DIR/update_comfibeats.sh"

chown -R "$SERVICE_USER:$SERVICE_GROUP" "$APP_DIR/playlists" "$APP_DIR/audio" "$APP_DIR/data"
chmod -R u=rwX,g=rX,o= "$APP_DIR/playlists" "$APP_DIR/audio" "$APP_DIR/data"

if [ -f "$APP_DIR/.env" ]; then
    chown root:"$SERVICE_GROUP" "$APP_DIR/.env"
    chmod 640 "$APP_DIR/.env"
fi

# 5. Verify bun binary is accessible to the unprivileged service user
if ! su -s /bin/sh "$SERVICE_USER" -c "test -x '$BUN_BIN'"; then
    echo "Error: $BUN_BIN is not executable by '$SERVICE_USER'. Install bun system-wide (e.g. /usr/local/bin/bun)." >&2
    exit 1
fi

# 6. Update systemd unit file (root-owned source)
if [ -f "$APP_DIR/comfibeats.service" ]; then
    echo "📄 Updating /etc/systemd/system/comfibeats.service..."
    sed "s|^ExecStart=.*|ExecStart=${BUN_BIN} index.js|" "$APP_DIR/comfibeats.service" > /etc/systemd/system/comfibeats.service
    chmod 644 /etc/systemd/system/comfibeats.service
    systemctl daemon-reload
fi

# 7. Restart the service
echo "🔄 Restarting comfibeats.service..."
systemctl restart comfibeats.service

echo "✅ Update complete! Service restarted."
systemctl status comfibeats.service --no-pager
