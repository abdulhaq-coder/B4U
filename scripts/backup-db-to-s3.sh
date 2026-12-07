#!/usr/bin/env bash
# Daily PostgreSQL -> S3 encrypted backup script for EC2 cron.
# Required environment variables (never hardcode secrets in this file):
#   S3_BUCKET           Target S3 bucket name (e.g. beauty4u-backups)
# Optional environment variables:
#   POSTGRES_CONTAINER  Docker container running Postgres (default: parlour_postgres)
#   POSTGRES_USER       PostgreSQL superuser/dump role (default: postgres)
#   BACKUP_DATABASES    Comma- or space-separated DB names (default: parlour_dev,parlour_staging,parlour_prod)
#   BACKUP_ENV          Environment prefix for S3 key (default: prod)
#   AWS_REGION          AWS region override for aws cli (optional)
#   TMP_DIR             Temporary working directory (default: /tmp)
#
# Example crontab (daily at 03:00 UTC):
#   0 3 * * * S3_BUCKET=my-bucket BACKUP_ENV=prod /opt/parlour/scripts/backup-db-to-s3.sh >> /var/log/parlour-db-backup.log 2>&1

set -euo pipefail

: "${S3_BUCKET:?S3_BUCKET environment variable is required}"

POSTGRES_CONTAINER="${POSTGRES_CONTAINER:-parlour_postgres}"
POSTGRES_USER="${POSTGRES_USER:-postgres}"
BACKUP_DATABASES="${BACKUP_DATABASES:-parlour_prod}"
BACKUP_ENV="${BACKUP_ENV:-prod}"
TMP_DIR="${TMP_DIR:-/tmp}"

TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
WORKDIR="$(mktemp -d "${TMP_DIR%/}/parlour-db-backup-${TIMESTAMP}-XXXXXX")"

cleanup() {
  rm -rf "${WORKDIR}"
}
trap cleanup EXIT

log() {
  printf '[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

if ! command -v docker >/dev/null 2>&1; then
  log "ERROR: docker CLI not found"
  exit 1
fi

if ! command -v aws >/dev/null 2>&1; then
  log "ERROR: aws CLI not found"
  exit 1
fi

if ! docker inspect --format='{{.State.Running}}' "${POSTGRES_CONTAINER}" 2>/dev/null | grep -qx 'true'; then
  log "ERROR: Postgres container '${POSTGRES_CONTAINER}' is not running"
  exit 1
fi

# Normalize comma-separated list into whitespace-separated tokens
DATABASES_LIST="${BACKUP_DATABASES//,/ }"
UPLOADED_COUNT=0

log "Starting PostgreSQL S3 backup (container=${POSTGRES_CONTAINER}, env=${BACKUP_ENV}, bucket=${S3_BUCKET})"

for DB_NAME in ${DATABASES_LIST}; do
  # Allow only safe identifier characters in database names
  if [[ ! "${DB_NAME}" =~ ^[a-zA-Z0-9_-]+$ ]]; then
    log "ERROR: Invalid database name '${DB_NAME}'"
    exit 1
  fi

  DUMP_FILE="${WORKDIR}/${DB_NAME}-${TIMESTAMP}.sql.gz"
  S3_KEY="db-backups/${BACKUP_ENV}/${DB_NAME}-${TIMESTAMP}.sql.gz"
  S3_URI="s3://${S3_BUCKET}/${S3_KEY}"

  log "Dumping database '${DB_NAME}'..."
  docker exec "${POSTGRES_CONTAINER}" pg_dump -U "${POSTGRES_USER}" -d "${DB_NAME}" --no-owner --no-privileges \
    | gzip -9 > "${DUMP_FILE}"

  if [[ ! -s "${DUMP_FILE}" ]]; then
    log "ERROR: Dump file for '${DB_NAME}' is empty"
    exit 1
  fi

  DUMP_SIZE="$(du -h "${DUMP_FILE}" | awk '{print $1}')"
  log "Uploading '${DB_NAME}' (${DUMP_SIZE}) to ${S3_URI} (SSE-AES256)..."

  AWS_ARGS=(s3 cp "${DUMP_FILE}" "${S3_URI}" --sse AES256 --only-show-errors)
  if [[ -n "${AWS_REGION:-}" ]]; then
    AWS_ARGS+=(--region "${AWS_REGION}")
  fi

  aws "${AWS_ARGS[@]}"
  rm -f "${DUMP_FILE}"

  UPLOADED_COUNT=$((UPLOADED_COUNT + 1))
  log "Successfully backed up '${DB_NAME}' -> ${S3_URI} (${DUMP_SIZE})"
done

log "Backup complete: ${UPLOADED_COUNT} database(s) uploaded to s3://${S3_BUCKET}/db-backups/${BACKUP_ENV}/"
