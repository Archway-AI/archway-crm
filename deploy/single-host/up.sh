#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
COMPOSE_FILE="${ROOT_DIR}/deploy/docker-compose.prod.yml"
COMPOSE_DISPLAY="deploy/docker-compose.prod.yml"
ENV_FILE="${CRM_ENV_FILE:-${ROOT_DIR}/deploy/.env}"
SEED_DEMO=0
PREBUILT=0

for arg in "$@"; do
  case "${arg}" in
    --seed) SEED_DEMO=1 ;;
    --prebuilt)
      PREBUILT=1
      COMPOSE_FILE="${ROOT_DIR}/docker-compose.prebuilt.yml"
      COMPOSE_DISPLAY="docker-compose.prebuilt.yml"
      ;;
    -h|--help)
      echo "Usage: ./deploy/single-host/up.sh [--prebuilt] [--seed]"
      echo "Generates deploy/.env if absent, migrates Postgres 18 as crm_admin to provision least-privilege crm_app, bootstraps the default empty B2B workspace pipeline (or adds sample records with --seed), and starts the CRM stack."
      echo "Pass --prebuilt to pull prebuilt GHCR images via docker-compose.prebuilt.yml (pull + up --no-build; defaults to latest published stable tag 2.6.1; override via CRM_IMAGE_TAG, ARCHWAY_IMAGE_TAG, or ARCHWAY_RELEASE_TAG for release candidates such as 2.7.0) instead of building locally."
      exit 0
      ;;
    *)
      echo "Unknown option: ${arg}" >&2
      exit 2
      ;;
  esac
done

command -v docker >/dev/null 2>&1 || { echo "docker is required" >&2; exit 1; }
docker compose version >/dev/null 2>&1 || { echo "docker compose v2 plugin is required" >&2; exit 1; }
docker info >/dev/null 2>&1 || { echo "docker daemon is not reachable; start Docker and retry" >&2; exit 1; }
command -v openssl >/dev/null 2>&1 || { echo "openssl is required" >&2; exit 1; }

# Preserve explicit caller URL overrides (including supported legacy aliases) across
# deploy/.env generation and sourcing without writing unquoted overrides to disk.
OVERRIDE_PUBLIC_BASE_URL="${CRM_PUBLIC_BASE_URL:-${CRM_PUBLIC_API_URL:-}}"
OVERRIDE_APP_URL="${CRM_APP_URL:-${CRM_APP_PUBLIC_URL:-}}"
OVERRIDE_PORTALS_URL="${CRM_PORTALS_URL:-${PORTALS_URL:-}}"

if [[ ! -f "${ENV_FILE}" ]]; then
  DEFAULT_PUBLIC_BASE_URL="http://127.0.0.1:4201"
  DEFAULT_APP_URL="http://127.0.0.1:3020"
  DEFAULT_PORTALS_URL="http://127.0.0.1:4321"
  if [[ -n "${CODESPACE_NAME:-}" && -n "${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN:-}" ]]; then
    DEFAULT_PUBLIC_BASE_URL="https://${CODESPACE_NAME}-4201.${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN}"
    DEFAULT_APP_URL="https://${CODESPACE_NAME}-3020.${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN}"
    DEFAULT_PORTALS_URL="https://${CODESPACE_NAME}-4321.${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN}"
  fi

  umask 077
  cat > "${ENV_FILE}" <<EOF
POSTGRES_ADMIN_PASSWORD=$(openssl rand -hex 24)
CRM_APP_PASSWORD=$(openssl rand -hex 24)
ARCHWAY_CRM_TOKEN=$(openssl rand -hex 24)
ARCHWAY_CRM_SESSION_SECRET=$(openssl rand -hex 32)
ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL=0
CRM_REPLY_SIGNING_SECRET=$(openssl rand -hex 24)
CRM_PORTAL_SIGNING_SECRET=$(openssl rand -hex 24)
CRM_COMMERCE_WEBHOOK_SECRET=$(openssl rand -hex 24)
CRM_VAULT_MASTER_KEY=$(openssl rand -hex 32)
CRM_PUBLIC_BASE_URL=${DEFAULT_PUBLIC_BASE_URL}
CRM_APP_URL=${DEFAULT_APP_URL}
CRM_PORTALS_URL=${DEFAULT_PORTALS_URL}
ARCHWAY_CRM_ORG_ID=org_demo
ARCHWAY_CRM_WORKER_ORGS=org_demo
CRM_MAIL_PROVIDER=sandbox
CRM_DISABLE_AUTOMATED_OUTBOUND=1
CRM_AI_PROVIDER=auto
EOF
  echo "Generated strong local secrets at ${ENV_FILE} (mode 600)."
fi

set -a
# shellcheck disable=SC1090
source "${ENV_FILE}"
set +a

if [[ -n "${OVERRIDE_PUBLIC_BASE_URL}" ]]; then
  export CRM_PUBLIC_BASE_URL="${OVERRIDE_PUBLIC_BASE_URL}"
fi
if [[ -n "${OVERRIDE_APP_URL}" ]]; then
  export CRM_APP_URL="${OVERRIDE_APP_URL}"
fi
if [[ -n "${OVERRIDE_PORTALS_URL}" ]]; then
  export CRM_PORTALS_URL="${OVERRIDE_PORTALS_URL}"
fi

ORG_ID="${ARCHWAY_CRM_ORG_ID:-org_demo}"

if [[ "${PREBUILT}" -eq 1 ]]; then
  RESOLVED_IMAGE_TAG="${CRM_IMAGE_TAG:-${ARCHWAY_IMAGE_TAG:-${ARCHWAY_RELEASE_TAG:-2.6.1}}}"
  RESOLVED_IMAGE_TAG="${RESOLVED_IMAGE_TAG#v}"
  export CRM_IMAGE_TAG="${RESOLVED_IMAGE_TAG}"
  echo "Pulling prebuilt GHCR images (tag: ${CRM_IMAGE_TAG}) via ${COMPOSE_DISPLAY}..."
  docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" pull

  echo "Starting Postgres 18, db-init, crm-api, crm-worker, crm-app, and crm-portals (prebuilt tag: ${CRM_IMAGE_TAG})..."
  CRM_SEED_DEMO_RECORDS="${SEED_DEMO}" docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" up -d --no-build --wait
else
  echo "Starting Postgres 18 and waiting for healthy status..."
  docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" up -d --wait postgres
  docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" build crm-api

  echo "Applying schema migrations and bootstrapping least-privilege crm_app role..."
  docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" run --rm --no-deps \
    -e ADMIN_DATABASE_URL="postgres://crm_admin:${POSTGRES_ADMIN_PASSWORD}@postgres:5432/archway_crm" \
    -e CRM_APP_PASSWORD="${CRM_APP_PASSWORD}" \
    crm-api \
    sh -c 'node packages/cli/dist/index.js migrate --database-url "$ADMIN_DATABASE_URL" --app-password "$CRM_APP_PASSWORD"'

  if [[ "${SEED_DEMO}" -eq 1 ]]; then
    echo "Seeding B2B workspace (${ORG_ID}) with sample records as crm_app..."
    docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" run --rm --no-deps \
      -e APP_DATABASE_URL="postgres://crm_app:${CRM_APP_PASSWORD}@postgres:5432/archway_crm" \
      -e SEED_ORG_ID="${ORG_ID}" \
      -e CRM_SEED_DEMO_RECORDS="1" \
      -e CRM_PORTAL_SIGNING_SECRET="${CRM_PORTAL_SIGNING_SECRET}" \
      -e CRM_REPLY_SIGNING_SECRET="${CRM_REPLY_SIGNING_SECRET}" \
      crm-api \
      sh -c 'node packages/cli/dist/index.js seed --database-url "$APP_DATABASE_URL" --org "$SEED_ORG_ID"'
  else
    echo "Bootstrapping empty B2B workspace (${ORG_ID}) schema and default sales pipeline as crm_app..."
    docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" run --rm --no-deps \
      -e APP_DATABASE_URL="postgres://crm_app:${CRM_APP_PASSWORD}@postgres:5432/archway_crm" \
      -e SEED_ORG_ID="${ORG_ID}" \
      -e CRM_SEED_DEMO_RECORDS="0" \
      crm-api \
      sh -c 'node packages/db/dist/seed.js --database-url "$APP_DATABASE_URL" --org "$SEED_ORG_ID"'
  fi

  echo "Starting crm-api, crm-worker, crm-app, and crm-portals..."
  docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" up -d --build --wait
fi

STOP_ENV_FILE="${CRM_ENV_FILE:-deploy/.env}"

echo ""
echo "Archway CRM standalone stack is running."
echo "  Workspace UI       ${CRM_APP_URL:-http://127.0.0.1:3020}/today"
echo "  First-run Sign-in  ${CRM_APP_URL:-http://127.0.0.1:3020}/sign-in"
echo "  API Explorer       ${CRM_PUBLIC_BASE_URL:-http://127.0.0.1:4201}/v1/docs"
echo "  OpenAPI 3.1 JSON   ${CRM_PUBLIC_BASE_URL:-http://127.0.0.1:4201}/v1/openapi.json"
echo "  Public Portals     ${CRM_PORTALS_URL:-http://127.0.0.1:4321}/"
echo "  Secrets file       ${ENV_FILE}"
echo "  Stop stack         docker compose --env-file ${STOP_ENV_FILE} -f ${COMPOSE_DISPLAY} down"
echo "  Optional Temporal  docker compose --env-file ${STOP_ENV_FILE} -f ${COMPOSE_DISPLAY} --profile temporal up -d temporal"
