#!/bin/bash
# Uso: scripts/carga/mkdb.sh <nome>. Cria, num Postgres local (nunca o do Supabase), um banco que imita o
# Supabase (schema auth, papéis anon/authenticated) e roda todas as migrações.
set -e
case "${PGHOST:-}" in *supabase*) echo "Nunca rode o teste de carga no banco de verdade."; exit 1;; esac
P="psql -h ${PGHOST:-/tmp/pg} -p ${PGPORT:-5433} -U ${PGUSER:-postgres} -v ON_ERROR_STOP=1 -q"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
$P -c "drop database if exists $1" -c "create database $1" 2>/dev/null
$P -d $1 <<'SQL'
create schema auth;
create table auth.users(id uuid primary key, phone text);
do $$ begin create role authenticated nologin; exception when others then null; end $$;
do $$ begin create role anon nologin; exception when others then null; end $$;
do $$ begin create role service_role nologin bypassrls; exception when others then null; end $$;
create function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create function auth.jwt() returns jsonb language sql stable as
  $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
create schema storage;
create table storage.buckets(id text primary key, name text, public boolean);
create table storage.objects(id serial, bucket_id text, name text);
create function storage.foldername(name text) returns text[] language sql as $$ select string_to_array(name, '/') $$;
SQL
for f in "$ROOT"/supabase/migrations/*.sql; do $P -d $1 -f $f >/dev/null 2>&1 || { echo FAIL $f; exit 1; }; done
$P -d $1 -c "grant usage on schema public, auth to anon, authenticated, service_role; grant select,insert,update,delete on all tables in schema public to anon, authenticated, service_role; grant usage on all sequences in schema public to anon, authenticated, service_role;"
echo "db $1 ok"
