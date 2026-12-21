#!/bin/bash

# Comfi Beats Service Setup Script
# Installs the Comfi Beats systemd service in-place from the repository directory
# (no file duplication to /opt).

set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
    echo "Error: setup_service.sh must be run as root (e.g. sudo ./setup_service.sh)." >&2
    exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${APP_DIR:-$SCRIPT_DIR}"
export PATH="/root/.bun/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
BUN_BIN="$(command -v bun || true)"

if [ -z "$BUN_BIN" ]; then
    echo "Error: bun was not found in PATH. Install bun first." >&2
    exit 1
fi
BUN_DIR="$(dirname "$BUN_BIN")"

# Default to repo owner (root if inside /root, otherwise existing owner or comfibeats)
DEFAULT_USER="$(stat -c '%U' "$APP_DIR" 2>/dev/null || stat -f '%Su' "$APP_DIR" 2>/dev/null || echo root)"
SERVICE_USER="${SERVICE_USER:-$DEFAULT_USER}"
SERVICE_GROUP="${SERVICE_GROUP:-$(id -gn "$SERVICE_USER" 2>/dev/null || echo "$SERVICE_USER")}"

echo "🚀 Starting Comfi Beats in-place service setup..."
echo "   APP_DIR: $APP_DIR"
echo "   USER:    $SERVICE_USER:$SERVICE_GROUP"
echo "   BUN:     $BUN_BIN"

cd "$APP_DIR"

# 1. Ensure required directories and config file exist
mkdir -p "$APP_DIR/playlists" "$APP_DIR/audio"
if [ ! -f "$APP_DIR/guild_settings.json" ]; then
    echo "{}" > "$APP_DIR/guild_settings.json"
fi

# 2. Protect .env secrets if present
if [ -f "$APP_DIR/.env" ]; then
    chown "$SERVICE_USER:$SERVICE_GROUP" "$APP_DIR/.env"
    chmod 600 "$APP_DIR/.env"
fi

# 3. Install dependencies and deploy commands
echo "📦 Installing dependencies with bun..."
"$BUN_BIN" install --frozen-lockfile

if [ -f "$APP_DIR/.env" ]; then
    echo "🚀 Deploying slash commands..."
    "$BUN_BIN" deploy-commands.js
else
    echo "⚠️ Warning: $APP_DIR/.env not found. Create it and run 'bun run deploy' before starting." >&2
fi

# 4. Verify bun binary is accessible to SERVICE_USER
if [ "$SERVICE_USER" != "root" ] && ! su -s /bin/sh "$SERVICE_USER" -c "test -x '$BUN_BIN'"; then
    echo "Error: $BUN_BIN is not executable by '$SERVICE_USER'. Install bun system-wide (e.g. /usr/local/bin/bun)." >&2
    exit 1
fi

# 5. Render and install systemd service file pointing directly at APP_DIR
echo "📄 Installing /etc/systemd/system/comfibeats.service..."
sed \
    -e "s|__SERVICE_USER__|${SERVICE_USER}|g" \
    -e "s|__SERVICE_GROUP__|${SERVICE_GROUP}|g" \
    -e "s|__APP_DIR__|${APP_DIR}|g" \
    -e "s|__BUN_DIR__|${BUN_DIR}|g" \
    -e "s|__BUN_BIN__|${BUN_BIN}|g" \
    "$APP_DIR/comfibeats.service" > /etc/systemd/system/comfibeats.service
chmod 644 /etc/systemd/system/comfibeats.service

# 6. Reload systemd daemon and enable service
systemctl daemon-reload
systemctl enable comfibeats.service

# 7. Start or restart service when .env is present
if [ -f "$APP_DIR/.env" ]; then
    echo "▶️ Starting comfibeats.service..."
    systemctl restart comfibeats.service
    echo "✅ Setup complete!"
    systemctl status comfibeats.service --no-pager
else
    echo "✅ Service installed. Add $APP_DIR/.env (chmod 600) then run:"
    echo "   sudo systemctl start comfibeats.service"
fi
