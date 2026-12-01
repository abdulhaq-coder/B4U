#!/bin/bash
set -euo pipefail

# Creates 3 completely isolated PostgreSQL roles & databases for prod, staging, and dev.
# Executed automatically by the postgres:16-alpine entrypoint on first volume initialization.

create_env_db() {
  local db_name="$1"
  local db_user="$2"
  local db_pass="$3"

  echo "Creating role and database: ${db_name} (user: ${db_user})"

  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-EOSQL
    DO \$\$
    BEGIN
      IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = '${db_user}') THEN
        CREATE ROLE ${db_user} LOGIN PASSWORD '${db_pass}';
      END IF;
    END
    \$\$;
    SELECT 'CREATE DATABASE ${db_name} OWNER ${db_user}'
      WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = '${db_name}')\gexec
    REVOKE ALL ON DATABASE ${db_name} FROM PUBLIC;
    GRANT ALL PRIVILEGES ON DATABASE ${db_name} TO ${db_user};
EOSQL

  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "${db_name}" <<-EOSQL
    ALTER SCHEMA public OWNER TO ${db_user};
    REVOKE ALL ON SCHEMA public FROM PUBLIC;
    GRANT ALL ON SCHEMA public TO ${db_user};
EOSQL
}

create_env_db "b4u_prod" "b4u_prod" "$PROD_DB_PASSWORD"
create_env_db "b4u_staging" "b4u_staging" "$STAGING_DB_PASSWORD"
create_env_db "b4u_dev" "b4u_dev" "$DEV_DB_PASSWORD"

echo "Successfully initialized b4u_prod, b4u_staging, and b4u_dev databases."
