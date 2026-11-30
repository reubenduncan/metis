#!/bin/sh
set -eu

export PGHOST=router PGDATABASE=postgres PGUSER=postgres PGCONNECT_TIMEOUT=3
for port in 5432 5433; do
  export PGPORT="$port"
  wait=0
  until [ "$(psql -qAtX -c "SELECT count(*) FROM pg_stat_replication WHERE sync_state = 'quorum' AND state = 'streaming'" 2>/dev/null)" -ge 2 ] 2>/dev/null; do
    wait=$((wait + 1))
    if [ "$wait" -ge 90 ]; then
      echo "Timed out waiting for both streaming replicas on port $port" >&2
      exit 1
    fi
    sleep 2
  done
  psql -qX -v ON_ERROR_STOP=1 <<'SQL'
\getenv application_password METIS_HA_SQL_PASSWORD
SELECT format('CREATE ROLE metis LOGIN PASSWORD %L', :'application_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'metis') \gexec
SELECT 'CREATE DATABASE metis OWNER metis'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'metis') \gexec
SQL
done
