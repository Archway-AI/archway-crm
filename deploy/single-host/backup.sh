#!/usr/bin/env bash
set -euo pipefail

# Logical backup using least-privilege read-only `crm_backup` role (BYPASSRLS for cross-tenant dumps).
# Never uses application `crm_app` role or superuser credentials.

: "${CRM_BACKUP_DATABASE_URL:?Set CRM_BACKUP_DATABASE_URL (postgres://crm_backup:...@host/db)}"
BACKUP_DIR="${CRM_BACKUP_DIR:-/var/backups/archway-crm}"
RETENTION_DAYS="${CRM_BACKUP_RETENTION_DAYS:-14}"

mkdir -p "${BACKUP_DIR}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_FILE="${BACKUP_DIR}/archway-crm-${STAMP}.sql.gz"

umask 077
pg_dump --format=plain --no-owner --no-privileges --strict-names "${CRM_BACKUP_DATABASE_URL}" | gzip -9 > "${OUT_FILE}"
sha256sum "${OUT_FILE}" > "${OUT_FILE}.sha256"

find "${BACKUP_DIR}" -type f -name 'archway-crm-*.sql.gz*' -mtime "+${RETENTION_DAYS}" -delete
echo "Backup complete: ${OUT_FILE}"
