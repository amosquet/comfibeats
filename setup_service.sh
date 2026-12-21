#!/bin/bash

# Comfi Beats Service Setup Script
# Installs the Comfi Beats systemd service under the unprivileged 'comfibeats' user.
# Code, scripts, .git, and unit file remain root-owned (non-writable by comfibeats).

set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
    echo "Error: setup_service.sh must be run as root (e.g. sudo ./setup_service.sh)." >&2
    exit 1
fi

APP_DIR="${APP_DIR:-/opt/comfibeats}"
SERVICE_USER="comfibeats"
SERVICE_GROUP="comfibeats"
BUN_BIN="$(command -v bun || true)"

if [ -z "$BUN_BIN" ]; then
    echo "Error: bun was not found in PATH. Install bun first." >&2
    exit 1
fi

echo "🚀 Starting Comfi Beats service setup..."

# 1. Ensure unprivileged system user and group exist without interactive login shell
if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
    echo "👤 Creating unprivileged system user '$SERVICE_USER'..."
    useradd -r -m -d "/home/$SERVICE_USER" -s /usr/sbin/nologin "$SERVICE_USER"
else
    echo "👤 User '$SERVICE_USER' already exists."
fi

# 2. Copy application files (including dotfiles like .env and .git) to APP_DIR
if [ "$(pwd)" != "$APP_DIR" ]; then
    echo "📁 Copying files to application directory $APP_DIR..."
    mkdir -p "$APP_DIR"
    cp -a . "$APP_DIR"/
fi

cd "$APP_DIR"

# 3. Ensure required writable runtime directories and config file exist
mkdir -p "$APP_DIR/playlists" "$APP_DIR/audio" "$APP_DIR/data"
if [ ! -f "$APP_DIR/data/guild_settings.json" ]; then
    if [ -f "$APP_DIR/guild_settings.json" ]; then
        cp "$APP_DIR/guild_settings.json" "$APP_DIR/data/guild_settings.json"
    else
        echo "{}" > "$APP_DIR/data/guild_settings.json"
    fi
fi

# 4. Install dependencies and deploy commands
echo "📦 Installing dependencies with bun..."
"$BUN_BIN" install --frozen-lockfile

if [ -f "$APP_DIR/.env" ]; then
    echo "🚀 Deploying slash commands..."
    GUILD_SETTINGS_PATH="$APP_DIR/data/guild_settings.json" "$BUN_BIN" deploy-commands.js
else
    echo "⚠️ Warning: $APP_DIR/.env not found. Create it and re-run deploy before starting the service." >&2
fi

# 5. Enforce least-privilege ownership and permissions
# Application code, .git, scripts, and unit file stay owned by root:comfibeats (read-only to service user).
echo "🔒 Configuring least-privilege permissions..."
chown -R root:"$SERVICE_GROUP" "$APP_DIR"
find "$APP_DIR" -maxdepth 1 -type f ! -name '.env' ! -name 'guild_settings.json' -exec chmod 644 {} +
chmod 755 "$APP_DIR"
find "$APP_DIR/commands" "$APP_DIR/events" "$APP_DIR/structures" "$APP_DIR/utils" "$APP_DIR/scripts" -type d -exec chmod 755 {} + 2>/dev/null || true
find "$APP_DIR/commands" "$APP_DIR/events" "$APP_DIR/structures" "$APP_DIR/utils" "$APP_DIR/scripts" -type f -exec chmod 644 {} + 2>/dev/null || true
[ -f "$APP_DIR/setup_service.sh" ] && chmod 750 "$APP_DIR/setup_service.sh"
[ -f "$APP_DIR/update_comfibeats.sh" ] && chmod 750 "$APP_DIR/update_comfibeats.sh"

# Runtime writable data directories only
chown -R "$SERVICE_USER:$SERVICE_GROUP" "$APP_DIR/playlists" "$APP_DIR/audio" "$APP_DIR/data"
chmod -R u=rwX,g=rX,o= "$APP_DIR/playlists" "$APP_DIR/audio" "$APP_DIR/data"

# Protect .env secrets (readable only by root and comfibeats group)
if [ -f "$APP_DIR/.env" ]; then
    chown root:"$SERVICE_GROUP" "$APP_DIR/.env"
    chmod 640 "$APP_DIR/.env"
fi

# 6. Verify bun binary is accessible to the unprivileged service user before updating systemd unit
if ! su -s /bin/sh "$SERVICE_USER" -c "test -x '$BUN_BIN'"; then
    echo "Error: $BUN_BIN is not executable by '$SERVICE_USER'. Install bun system-wide (e.g. /usr/local/bin/bun)." >&2
    exit 1
fi

# 7. Install systemd service file with detected bun binary path
echo "📄 Installing comfibeats.service to /etc/systemd/system/..."
sed "s|^ExecStart=.*|ExecStart=${BUN_BIN} index.js|" "$APP_DIR/comfibeats.service" > /etc/systemd/system/comfibeats.service
chmod 644 /etc/systemd/system/comfibeats.service

# 8. Reload systemd daemon and enable service
systemctl daemon-reload
systemctl enable comfibeats.service

# 9. Start or restart service only when .env is present
if [ -f "$APP_DIR/.env" ]; then
    echo "▶️ Starting comfibeats.service..."
    systemctl restart comfibeats.service
    echo "✅ Setup complete! Service is active under unprivileged user '$SERVICE_USER'."
    systemctl status comfibeats.service --no-pager
else
    echo "✅ Files installed. Add $APP_DIR/.env (chmod 640, root:$SERVICE_GROUP) then run:"
    echo "   sudo systemctl start comfibeats.service"
fi
