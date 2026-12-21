#!/bin/bash

# Comfi Beats Update Script
# Pulls latest fast-forward changes in-place, syncs dependencies, deploys commands,
# protects .env permissions, and restarts comfibeats.service.

set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
    echo "Error: update_comfibeats.sh must be run as root (e.g. sudo ./update_comfibeats.sh)." >&2
    exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${APP_DIR:-$SCRIPT_DIR}"
export PATH="/root/.bun/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
BUN_BIN="$(command -v bun || true)"

if [ -z "$BUN_BIN" ]; then
    echo "Error: bun was not found in PATH." >&2
    exit 1
fi

echo "🚀 Starting Comfi Beats update in $APP_DIR..."
cd "$APP_DIR"

# 1. Pull latest changes (fast-forward only)
echo "📥 Pulling latest changes from GitHub..."
git pull --ff-only

# 2. Ensure runtime directories exist and .env stays private
mkdir -p "$APP_DIR/playlists" "$APP_DIR/audio"
if [ -f "$APP_DIR/.env" ]; then
    chmod 600 "$APP_DIR/.env"
fi

# 3. Sync dependencies and deploy slash commands
echo "📦 Syncing environment with bun..."
"$BUN_BIN" install --frozen-lockfile

if [ -f "$APP_DIR/.env" ]; then
    echo "🚀 Deploying slash commands..."
    "$BUN_BIN" deploy-commands.js
fi

# 4. Restart the service
echo "🔄 Restarting comfibeats.service..."
systemctl restart comfibeats.service

echo "✅ Update complete! Service restarted."
systemctl status comfibeats.service --no-pager
