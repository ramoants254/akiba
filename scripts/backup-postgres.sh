#!/usr/bin/env sh
set -eu
umask 077
target="${1:-akiba-backup-$(date +%Y%m%d-%H%M%S).sql}"
docker compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB"' > "$target"
echo "Database backup written to $target"
