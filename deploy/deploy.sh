#!/bin/bash
# Run this from Git Bash on Windows.
# You will be asked for the VPS password ONCE.

VPS_IP="37.60.249.140"
VPS_USER="root"
REMOTE="$VPS_USER@$VPS_IP"
APP_DIR="/opt/skillup-chat"
CTRL="/tmp/skillup-ssh-$$"   # unique control socket per run

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BACKEND_DIR="$(dirname "$SCRIPT_DIR")/backend"

SSH="ssh -o StrictHostKeyChecking=no -o ControlPath=$CTRL"
SCP="scp -o StrictHostKeyChecking=no -o ControlPath=$CTRL"

cleanup() { ssh -o ControlPath="$CTRL" -O exit "$REMOTE" 2>/dev/null || true; }
trap cleanup EXIT

echo "========================================"
echo "  SkillUp Chat — VPS Deployment"
echo "  Target: $VPS_IP"
echo "========================================"
echo ""

# Open a persistent SSH connection — single password prompt
echo "Connecting to $VPS_IP (enter password once)..."
ssh -M -S "$CTRL" -f -N -o StrictHostKeyChecking=no "$REMOTE"
echo "Connected."
echo ""

# Create directory tree on VPS
echo "--- Creating app directories ---"
$SSH "$REMOTE" "mkdir -p $APP_DIR/middleware $APP_DIR/routes $APP_DIR/uploads $APP_DIR/data"

# Upload backend files
echo "--- Uploading backend files ---"
$SCP "$BACKEND_DIR/server.js"                "root@$VPS_IP:$APP_DIR/"
$SCP "$BACKEND_DIR/db.js"                    "root@$VPS_IP:$APP_DIR/"
$SCP "$BACKEND_DIR/package.json"             "root@$VPS_IP:$APP_DIR/"
$SCP "$BACKEND_DIR/ecosystem.config.js"      "root@$VPS_IP:$APP_DIR/"
$SCP "$BACKEND_DIR/middleware/auth.js"       "root@$VPS_IP:$APP_DIR/middleware/"
$SCP "$BACKEND_DIR/routes/auth.js"           "root@$VPS_IP:$APP_DIR/routes/"
$SCP "$BACKEND_DIR/routes/messages.js"       "root@$VPS_IP:$APP_DIR/routes/"
$SCP "$BACKEND_DIR/routes/documents.js"      "root@$VPS_IP:$APP_DIR/routes/"

# Restart the app — fast path: just reload if PM2 knows the process
echo ""
echo "--- Restarting app ---"
$SSH "$REMOTE" "cd $APP_DIR && (pm2 reload skillup-chat 2>/dev/null || (npm install --production --silent && pm2 start server.js --name skillup-chat)); pm2 save --force"

echo ""
echo "--- Health check ---"
sleep 2
$SSH "$REMOTE" "curl -s http://localhost:3001/health || curl -s http://localhost:3000/health"

echo ""
echo "============================================="
echo "  Deployment complete!"
echo "  API: http://$VPS_IP:3001"
echo "============================================="
