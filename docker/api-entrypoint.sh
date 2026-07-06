#!/bin/sh
# Apply migrations (and optionally seed demo data) before starting the API.
set -e

echo "[vaka-api] applying migrations..."
npx prisma migrate deploy

if [ "${SEED:-false}" = "true" ]; then
  # The seed creates demo accounts with well-known passwords. Never allow that in production.
  if [ "${NODE_ENV}" = "production" ]; then
    echo "[vaka-api] REFUSING to seed demo data in production (SEED=true + NODE_ENV=production)." >&2
    echo "[vaka-api] Unset SEED, or provision real accounts via the MINISTRY endpoint." >&2
    exit 1
  fi
  echo "[vaka-api] seeding demo data..."
  npx prisma db seed || echo "[vaka-api] seed skipped/failed (continuing)"
fi

echo "[vaka-api] starting..."
exec "$@"
