#!/usr/bin/env bash
# One-stop VPS helper (Ubuntu/Debian). Usage:  ./deploy/vps.sh <command>
#   setup    install Docker, open the firewall, create .env          (run once, with sudo)
#   start    build and start the API + HTTPS proxy                   (also used for updates)
#   update   git pull (if this is a git clone) and rebuild
#   restart | stop | logs | status
set -euo pipefail
cd "$(dirname "$0")/.."

SSH_PORT="${SSH_PORT:-22}"
dc() { docker compose "$@"; }

need_env() {
  [ -f .env ] || { echo "No .env yet. Run: sudo ./deploy/vps.sh setup"; exit 1; }
  grep -Eq '^MONGODB_URI=.+' .env || { echo "Fill in .env first (MONGODB_URI, bot tokens, ...)."; exit 1; }
}

case "${1:-help}" in
  setup)
    [ "$(id -u)" -eq 0 ] || { echo "Run with sudo."; exit 1; }
    command -v docker >/dev/null || curl -fsSL https://get.docker.com | sh
    if command -v ufw >/dev/null; then
      echo "Firewall: allowing SSH on port ${SSH_PORT}, 80 and 443 (set SSH_PORT=... if your SSH port differs!)"
      ufw allow "${SSH_PORT}/tcp" && ufw allow 80/tcp && ufw allow 443 && ufw --force enable
    fi
    if [ ! -f .env ]; then cp .env.example .env; chmod 600 .env; fi
    # Secret that encrypts API keys in the database (so /apikey can always show the key).
    if grep -q '^KEY_ENC_SECRET=$' .env; then
      sed -i "s|^KEY_ENC_SECRET=.*|KEY_ENC_SECRET=$(openssl rand -hex 32)|" .env
      echo "Generated KEY_ENC_SECRET in .env - keep a private backup of it."
    fi
    # No domain? Use <ip>.sslip.io: free hostname that points to this server, Caddy gets HTTPS for it.
    if grep -q '^DOMAIN=api.example.com' .env; then
      IP="$(curl -4 -fsS --max-time 8 https://ifconfig.me 2>/dev/null || hostname -I | awk '{print $1}')"
      if [[ "$IP" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
        HOST_NAME="${IP//./-}.sslip.io"
        sed -i "s|^DOMAIN=.*|DOMAIN=${HOST_NAME}|; s|^API_BASE_URL=.*|API_BASE_URL=https://${HOST_NAME}|" .env
        echo "Public URL set to: https://${HOST_NAME}   (use your own domain later by editing DOMAIN and API_BASE_URL in .env)"
      fi
    fi
    echo
    echo "Next: fill the tokens in .env (nano .env), then run:  ./deploy/vps.sh start"
    ;;
  start)
    need_env
    dc up -d --build
    docker image prune -f >/dev/null
    sleep 5
    dc ps
    ;;
  update)
    need_env
    if [ -d .git ]; then git pull --ff-only; fi
    dc up -d --build
    docker image prune -f >/dev/null
    dc ps
    ;;
  restart) dc restart app ;;
  stop)    dc down ;;
  logs)    dc logs -f --tail=100 app ;;
  status)
    dc ps
    curl -fsS http://127.0.0.1:8000/health || echo "App is not answering yet (see: ./deploy/vps.sh logs)"
    echo
    ;;
  *)
    sed -n '2,7p' "$0" | sed 's/^# \{0,1\}//'
    ;;
esac
