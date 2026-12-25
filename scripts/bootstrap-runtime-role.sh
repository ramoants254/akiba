#!/usr/bin/env sh
set -eu

: "${AKIBA_APP_USER:?Set AKIBA_APP_USER}"
: "${AKIBA_APP_PASSWORD:?Set AKIBA_APP_PASSWORD}"

if [ -n "${DATABASE_ADMIN_URL:-}" ]; then
  set -- psql "$DATABASE_ADMIN_URL" -v ON_ERROR_STOP=1
else
  : "${POSTGRES_USER:?Set POSTGRES_USER when running from the PostgreSQL init directory}"
  : "${POSTGRES_DB:?Set POSTGRES_DB when running from the PostgreSQL init directory}"
  set -- psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" -v ON_ERROR_STOP=1
fi

"$@" <<'SQL'
\getenv app_user AKIBA_APP_USER
\getenv app_password AKIBA_APP_PASSWORD
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'app_user', :'app_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'app_user') \gexec
SELECT format('ALTER ROLE %I WITH LOGIN PASSWORD %L', :'app_user', :'app_password') \gexec
SELECT format('GRANT CONNECT, CREATE ON DATABASE %I TO %I', current_database(), :'app_user') \gexec
SELECT format('ALTER SCHEMA public OWNER TO %I', :'app_user') \gexec
SQL
