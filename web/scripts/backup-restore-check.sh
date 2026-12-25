#!/usr/bin/env bash
# Back up the running test stack, damage its database and restore it, with the
# commands production uses: the daily backup service, `just prod-backup` and
# `just prod-restore`, all pointed at the test stack. Run after `just test-up`;
# CI does. The database ends as it was, and the web service runs again.
set -euo pipefail
umask 077

cd "$(dirname "${BASH_SOURCE[0]}")/../.."
work="$(mktemp -d)"
backups="$work/backups"
mkdir "$backups"
web_stopped=false
finish() {
    if [ "$web_stopped" = true ]; then
        bash scripts/run_web_compose.sh test start web || true
    fi
    rm -rf -- "${work:?}"
}
trap finish EXIT
fail() {
    echo "BACKUP AND RESTORE CHECK FAILED: $*" >&2
    exit 1
}

# The test env file with dumps going to a directory of this run. The default is
# where production keeps its dumps, and the daily backup deletes old ones.
env_file="$(bash scripts/resolve_web_env_file.sh test)"
{
    grep -vE '^[[:space:]]*(export[[:space:]]+)?BACKUP_(DIR|UID|GID)[[:space:]]*=' "$env_file"
    printf '\nBACKUP_DIR=%s\nBACKUP_UID=%s\nBACKUP_GID=%s\n' "$backups" "$(id -u)" "$(id -g)"
} >"$work/web.env"
export BESEDY_WEB_ENV_TEST="$work/web.env"

compose() { bash scripts/run_web_compose.sh test --profile backup "$@"; }
backup_source="$(compose config --format json |
    jq -r '.services.backup.volumes[] | select(.target == "/backups") | .source')"
[ "$backup_source" = "$backups" ] || fail "dumps would go to $backup_source"

# The recipes with their compose commands replaced; the test stack has no jobs API.
prod_recipe() {
    just --set prod_compose "bash ../scripts/run_web_compose.sh test --profile backup" \
        --set jobs_prod_compose true "$@"
}
sql() {
    # shellcheck disable=SC2016 # expanded inside the container
    compose exec -T db sh -c 'psql -XqAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<<"$1"
}
# Everything in the database: schema, permissions and rows. pg_dump puts a
# random key on its \restrict lines. Sorted, because a restore may store the
# same rows in another order.
contents() {
    # shellcheck disable=SC2016 # expanded inside the container
    compose exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB"' </dev/null |
        grep -vE '^\\(un)?restrict ' | LC_ALL=C sort
}

# Production's two database users, so that their permissions are restored too.
if [ "$(sql "SELECT count(*) FROM pg_roles WHERE rolname = 'besedy_app';")" = 0 ]; then
    compose exec -T -e MIGRATE_PASSWORD=migrator -e APP_PASSWORD=app db bash <web/init-db-users.sh
fi
sql "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO besedy_app;
     REVOKE DELETE ON TABLE public.audit_log FROM besedy_app;"
[ "$(sql "SELECT count(*) > 0 FROM users;")" = t ] || fail "the test database is not seeded"

web_stopped=true
compose stop web
contents >"$work/before.sql"
prod_recipe prod-backup >/dev/null
compose run --rm --no-deps backup >/dev/null

restored=0
for path in "$backups"/deploy/besedy_deploy_*.sql.gz "$backups"/besedy_*.sql.gz; do
    [ -f "$path" ] || fail "no dump at $path"
    name="${path#"$backups"/}"
    sql "SET client_min_messages = error; TRUNCATE users CASCADE; CREATE TABLE made_after_the_backup (id int);"
    contents >"$work/damaged.sql"
    if cmp -s "$work/before.sql" "$work/damaged.sql"; then fail "the database was not damaged"; fi

    if ! CONFIRM_PROD_RESTORE="$name" prod_recipe prod-restore "$name" >"$work/restore.log" 2>&1; then
        tail -n 30 "$work/restore.log" >&2
        fail "$name did not restore"
    fi
    contents >"$work/after.sql"
    if ! diff "$work/before.sql" "$work/after.sql" >"$work/difference"; then
        head -n 30 "$work/difference" >&2
        fail "the database restored from $name differs from the one backed up"
    fi
    echo "OK    $name restores the whole database"
    restored=$((restored + 1))
done
[ "$restored" = 2 ] || fail "expected a deploy and a daily dump, restored $restored"

compose start web
web_stopped=false
# With a good dump, so that nothing else can be what stops it.
if CONFIRM_PROD_RESTORE="$name" prod_recipe prod-restore "$name" >"$work/restore.log" 2>&1 ||
    ! grep -q "Stop the production web service" "$work/restore.log"; then
    tail -n 30 "$work/restore.log" >&2
    fail "a restore was not refused while the web service runs"
fi
echo "OK    a restore is refused while the web service runs"
echo "BACKUP AND RESTORE CHECK PASSED"
