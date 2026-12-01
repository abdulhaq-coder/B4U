#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Beauty4U — AWS Free Tier (Ubuntu 24.04 LTS, t3.micro 1 GB RAM) One-Shot Setup
# Safe to re-run (idempotent): never overwrites existing .env files or swapfile.
#
# Usage (from cloned repo on EC2):
#   bash deploy/ec2-setup.sh
# ==============================================================================

TARGET_USER="${SUDO_USER:-ubuntu}"
if ! id "$TARGET_USER" >/dev/null 2>&1; then
  TARGET_USER="$(whoami)"
fi
TARGET_HOME="$(eval echo "~${TARGET_USER}")"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "==> [1/7] Configuring 4 GB swapfile for t3.micro (1 GB RAM safety net)..."
if [ ! -f /swapfile ]; then
  sudo fallocate -l 4G /swapfile || sudo dd if=/dev/zero of=/swapfile bs=1M count=4096 status=progress
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile
  sudo swapon /swapfile
  if ! grep -q '^/swapfile ' /etc/fstab; then
    echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
  fi
  echo "    Created and enabled 4 GB /swapfile."
else
  if ! swapon --show | grep -q '/swapfile'; then
    sudo swapon /swapfile
  fi
  echo "    /swapfile already exists — skipping creation."
fi

echo 'vm.swappiness=20' | sudo tee /etc/sysctl.d/99-b4u-swap.conf >/dev/null
sudo sysctl -p /etc/sysctl.d/99-b4u-swap.conf >/dev/null

echo "==> [2/7] Installing Docker Engine, Docker Compose v2, Git, Nginx, Certbot..."
sudo apt-get update -y
sudo apt-get install -y --no-install-recommends \
  ca-certificates \
  curl \
  gnupg \
  git \
  nginx \
  certbot \
  python3-certbot-nginx \
  openssl

if ! command -v docker >/dev/null 2>&1; then
  sudo install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg | sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg
  sudo chmod a+r /etc/apt/keyrings/docker.gpg
  # shellcheck disable=SC1091
  . /etc/os-release
  echo \
    "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu \
    ${VERSION_CODENAME} stable" | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
  sudo apt-get update -y
  sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
else
  echo "    Docker already installed — skipping."
fi

sudo systemctl enable --now docker
sudo systemctl enable --now nginx
sudo usermod -aG docker "$TARGET_USER"

echo "==> [3/7] Creating application directories owned by ${TARGET_USER}:${TARGET_USER}..."
mkdir -p \
  "${TARGET_HOME}/app-infra" \
  "${TARGET_HOME}/app-prod/B4U" \
  "${TARGET_HOME}/app-staging/B4U" \
  "${TARGET_HOME}/app-dev/B4U"

sudo chown -R "${TARGET_USER}:${TARGET_USER}" \
  "${TARGET_HOME}/app-infra" \
  "${TARGET_HOME}/app-prod" \
  "${TARGET_HOME}/app-staging" \
  "${TARGET_HOME}/app-dev"

echo "==> [4/7] Creating shared external Docker network (b4u-net)..."
if ! sudo docker network inspect b4u-net >/dev/null 2>&1; then
  sudo docker network create b4u-net
  echo "    Created Docker network b4u-net."
else
  echo "    Docker network b4u-net already exists — skipping."
fi

echo "==> [5/7] Copying shared infra compose & DB init script into ${TARGET_HOME}/app-infra..."
if [ -f "${SCRIPT_DIR}/docker-compose.infra.yml" ] && [ -f "${SCRIPT_DIR}/init-dbs.sh" ]; then
  cp "${SCRIPT_DIR}/docker-compose.infra.yml" "${TARGET_HOME}/app-infra/docker-compose.infra.yml"
  cp "${SCRIPT_DIR}/init-dbs.sh" "${TARGET_HOME}/app-infra/init-dbs.sh"
  chmod +x "${TARGET_HOME}/app-infra/init-dbs.sh"
  sudo chown "${TARGET_USER}:${TARGET_USER}" \
    "${TARGET_HOME}/app-infra/docker-compose.infra.yml" \
    "${TARGET_HOME}/app-infra/init-dbs.sh"
else
  echo "    WARNING: Run this script from the cloned repo to auto-copy docker-compose.infra.yml & init-dbs.sh."
fi

echo "==> [6/7] Generating strong cryptographically random .env files (if not already present)..."
INFRA_ENV="${TARGET_HOME}/app-infra/.env"
if [ ! -f "$INFRA_ENV" ]; then
  cat > "$INFRA_ENV" <<EOF
POSTGRES_USER=b4u_root
POSTGRES_PASSWORD=$(openssl rand -hex 24)
POSTGRES_DB=postgres
PROD_DB_PASSWORD=$(openssl rand -hex 24)
STAGING_DB_PASSWORD=$(openssl rand -hex 24)
DEV_DB_PASSWORD=$(openssl rand -hex 24)
REDIS_PASSWORD=$(openssl rand -hex 24)
EOF
  chmod 600 "$INFRA_ENV"
  echo "    Generated ${INFRA_ENV}"
else
  echo "    ${INFRA_ENV} already exists — preserving existing secrets."
fi

# Load generated/existing infra passwords for app .env generation
set -a
# shellcheck disable=SC1090
source "$INFRA_ENV"
set +a

generate_app_env() {
  local env_file="$1"
  local node_env="$2"
  local db_name="$3"
  local db_user="$4"
  local db_pass="$5"
  local redis_db="$6"
  local cors_origins="$7"
  local s3_bucket="$8"
  local admin_email="$9"

  if [ -f "$env_file" ]; then
    echo "    ${env_file} already exists — preserving existing file."
    return
  fi

  cat > "$env_file" <<EOF
NODE_ENV=${node_env}
PORT=3000

DATABASE_URL=postgresql://${db_user}:${db_pass}@b4u_postgres:5432/${db_name}?schema=public
REDIS_URL=redis://:${REDIS_PASSWORD}@b4u_redis:6379/${redis_db}
CORS_ORIGINS=${cors_origins}

JWT_ACCESS_SECRET=$(openssl rand -hex 32)
JWT_REFRESH_SECRET=$(openssl rand -hex 32)
JWT_ACCESS_TTL_SECONDS=900
JWT_REFRESH_TTL_DAYS=7
OTP_SECRET=$(openssl rand -hex 32)

# TODO: Configure real SMTP credentials (AWS SES eu-north-1, Brevo, Resend, etc.)
SMTP_HOST=email-smtp.eu-north-1.amazonaws.com
SMTP_PORT=587
SMTP_USER=TODO_REPLACE_SMTP_USER
SMTP_PASS=TODO_REPLACE_SMTP_PASS
MAIL_FROM="Beauty4U <no-reply@beautie4u.com>"

# Optional: Social OAuth Client IDs (comma-separated)
GOOGLE_CLIENT_IDS=
APPLE_CLIENT_IDS=

# TODO: Configure AWS S3 IAM keys (eu-north-1 Stockholm Free Tier)
S3_ENDPOINT=
S3_REGION=eu-north-1
S3_BUCKET=${s3_bucket}
S3_ACCESS_KEY_ID=TODO_REPLACE_AWS_ACCESS_KEY_ID
S3_SECRET_ACCESS_KEY=TODO_REPLACE_AWS_SECRET_ACCESS_KEY
S3_FORCE_PATH_STYLE=false
MEDIA_PUBLIC_BASE_URL=https://${s3_bucket}.s3.eu-north-1.amazonaws.com

# Initial Platform Admin Seed (change password after first login!)
ADMIN_EMAIL=${admin_email}
ADMIN_PASSWORD=$(openssl rand -hex 16)
EOF
  chmod 600 "$env_file"
  echo "    Generated ${env_file}"
}

generate_app_env \
  "${TARGET_HOME}/app-prod/B4U/.env" \
  "production" \
  "b4u_prod" "b4u_prod" "$PROD_DB_PASSWORD" \
  "0" \
  "https://beautie4u.com,https://www.beautie4u.com,https://admin.beautie4u.com" \
  "beautie4u-media-prod" \
  "admin@beautie4u.com"

generate_app_env \
  "${TARGET_HOME}/app-staging/B4U/.env" \
  "production" \
  "b4u_staging" "b4u_staging" "$STAGING_DB_PASSWORD" \
  "1" \
  "https://staging.beautie4u.com,https://admin.staging.beautie4u.com" \
  "beautie4u-media-staging" \
  "admin@staging.beautie4u.com"

generate_app_env \
  "${TARGET_HOME}/app-dev/B4U/.env" \
  "development" \
  "b4u_dev" "b4u_dev" "$DEV_DB_PASSWORD" \
  "2" \
  "https://dev.beautie4u.com,http://localhost:3000,http://localhost:3001,http://localhost:5173" \
  "beautie4u-media-dev" \
  "admin@dev.beautie4u.com"

sudo chown -R "${TARGET_USER}:${TARGET_USER}" \
  "${TARGET_HOME}/app-infra" \
  "${TARGET_HOME}/app-prod" \
  "${TARGET_HOME}/app-staging" \
  "${TARGET_HOME}/app-dev"

echo "==> [7/7] Setup complete!"
echo ""
echo "=============================================================================="
echo " NEXT STEPS ON EC2"
echo "=============================================================================="
echo "1. Apply docker group membership (or disconnect & SSH back in):"
echo "     newgrp docker"
echo ""
echo "2. Start shared PostgreSQL + Redis infrastructure:"
echo "     cd ~/app-infra && docker compose -f docker-compose.infra.yml up -d"
echo "     docker compose -f docker-compose.infra.yml ps"
echo ""
echo "3. Fill in the # TODO AWS S3 & SMTP credentials in your .env files:"
echo "     nano ~/app-dev/B4U/.env"
echo "     nano ~/app-staging/B4U/.env"
echo "     nano ~/app-prod/B4U/.env"
echo ""
echo "4. Install Nginx reverse proxy config:"
echo "     sudo cp ${SCRIPT_DIR}/nginx-beautie4u.conf /etc/nginx/sites-available/beautie4u"
echo "     sudo ln -sf /etc/nginx/sites-available/beautie4u /etc/nginx/sites-enabled/beautie4u"
echo "     sudo rm -f /etc/nginx/sites-enabled/default"
echo "     sudo nginx -t && sudo systemctl reload nginx"
echo ""
echo "5. After GoDaddy DNS A records point to this EC2 Elastic IP, issue SSL certs:"
echo "     sudo certbot --nginx -d api.beautie4u.com -d api.staging.beautie4u.com -d api.dev.beautie4u.com"
echo ""
echo "6. Add GitHub Actions Secrets (EC2_HOST & EC2_SSH_KEY) and re-run workflow!"
echo "=============================================================================="
