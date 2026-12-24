#!/usr/bin/env bash

set -euo pipefail

mode="${1:-}"
instance="${2:-}"
expected_internal_network="${3:-}"
# false for commands that never create or change containers (ps, logs, exec,
# down), so they keep working while an env file still needs migrating.
changes_resources="${4:-true}"

if [[ -z "$mode" || -z "$instance" || -z "$expected_internal_network" ]]; then
  echo "Usage: $0 <development|production|test> <compose-instance> <internal-network> [changes-resources]" >&2
  exit 1
fi

case "$mode" in
  development | production | test) ;;
  *)
    echo "Unsupported mode: $mode" >&2
    exit 1
    ;;
esac

if ! command -v jq >/dev/null 2>&1; then
  echo "jq is required to validate the rendered web Compose configuration" >&2
  exit 1
fi

config="$(cat)"
expected_project="besedy-$instance"

fail() {
  echo "Unsafe web Compose configuration for $mode: $1" >&2
  exit 1
}

actual_project="$(jq -r '.name // empty' <<<"$config")"
[[ "$actual_project" == "$expected_project" ]] \
  || fail "project is '$actual_project', expected '$expected_project'"

actual_app_env="$(jq -r '.services.web.environment.APP_ENV // empty' <<<"$config")"
[[ "$actual_app_env" == "$mode" ]] \
  || fail "web APP_ENV is '$actual_app_env', expected '$mode'"

actual_default_network="$(jq -r '.networks.default.name // empty' <<<"$config")"
[[ "$actual_default_network" == "${expected_project}_default" ]] \
  || fail "default network is '$actual_default_network', expected '${expected_project}_default'"

# The host egress policy matches br-bsdy* bridges only (docs/web/egress-isolation.md).
actual_default_bridge="$(jq -r '.networks.default.driver_opts["com.docker.network.bridge.name"] // empty' <<<"$config")"
[[ "$actual_default_bridge" == br-bsdy* ]] \
  || fail "default network bridge name is '$actual_default_bridge', expected a br-bsdy* name"
jq -e '.networks.default.enable_ipv6 == false' <<<"$config" >/dev/null \
  || fail "default network must set enable_ipv6: false"

# Containers cannot reach the host (docs/web/egress-isolation.md), and web no
# longer maps host.docker.internal; a container created from an env file that
# still names it would only time out. RAG_COLBERT_URL is now
# http://besedy-colbert:8192/query.
if [[ "$changes_resources" == true ]]; then
  host_alias_keys="$(jq -r '.services.web.environment // {} | to_entries[] | select((.value // "") | tostring | contains("host.docker.internal")) | .key' <<<"$config" | paste -sd, -)"
  [[ -z "$host_alias_keys" ]] \
    || fail "web environment still points at host.docker.internal ($host_alias_keys); containers cannot reach the host, use the container name on besedy-internal"
fi

actual_internal_network="$(jq -r '.networks.besedy_internal.name // empty' <<<"$config")"
[[ "$actual_internal_network" == "$expected_internal_network" ]] \
  || fail "internal network is '$actual_internal_network', expected '$expected_internal_network'"
jq -e '.networks.besedy_internal.external == true' <<<"$config" >/dev/null \
  || fail "internal network must be external"

db_networks="$(jq -c '.services.db.networks | keys | sort' <<<"$config")"
[[ "$db_networks" == '["default"]' ]] \
  || fail "database must only join the project default network; got $db_networks"
web_networks="$(jq -c '.services.web.networks | keys | sort' <<<"$config")"
[[ "$web_networks" == '["besedy_internal","default"]' ]] \
  || fail "web must join only the project default and shared internal networks; got $web_networks"

# Every jobs runtime on the shared internal network answers to the Compose
# service name jobs-api, so that name picks one of them at random. Web must
# name its own runtime's container: another runtime's container is the same
# cross-environment leak on purpose, and besedy-jobs-api is a development-only
# alias. Hosts outside the runtime naming pattern stay allowed.
case "$mode" in
  development) expected_jobs_api_host="besedy-dev-jobs-api" ;;
  production) expected_jobs_api_host="besedy-prod-jobs-api" ;;
  test) expected_jobs_api_host="besedy-test-jobs-api" ;;
esac
jobs_api_url="$(jq -r '.services.web.environment.JOBS_API_BASE_URL // empty' <<<"$config")"
jobs_api_host="${jobs_api_url#*://}"
jobs_api_host="${jobs_api_host%%[:/]*}"
case "$jobs_api_host" in
  jobs-api)
    fail "web JOBS_API_BASE_URL '$jobs_api_url' names a Compose service alias on $expected_internal_network; unset it in the env file to use http://$expected_jobs_api_host:8390, or name this mode's runtime container"
    ;;
  besedy-jobs-api)
    [[ "$mode" == "development" ]] \
      || fail "web JOBS_API_BASE_URL '$jobs_api_url' names the development jobs runtime; use http://$expected_jobs_api_host:8390"
    ;;
  besedy-*-jobs-api)
    [[ "$jobs_api_host" == "$expected_jobs_api_host" ]] \
      || fail "web JOBS_API_BASE_URL '$jobs_api_url' names another environment's jobs runtime; use http://$expected_jobs_api_host:8390"
    ;;
esac

# Tests have their own search stand-in (rag-mock). The shared ColBERT service
# also answers production queries, so a stale test env file must not reach it.
if [[ "$mode" == test && "$changes_resources" == true ]]; then
  rag_url="$(jq -r '.services.web.environment.RAG_COLBERT_URL // empty' <<<"$config")"
  [[ "$rag_url" != *//besedy-colbert[:/]* ]] \
    || fail "web RAG_COLBERT_URL '$rag_url' names the shared ColBERT service; use http://rag-mock:18192/query"
fi

invalid_container_names="$(
  jq -r --arg project "$expected_project" '
    .services
    | to_entries[]
    | select(.value.container_name != null)
    | .expected_suffix = (if .key == "oauth-mock" then "oauth" else .key end)
    | select(.value.container_name != ($project + "-" + .expected_suffix))
    | "\(.key)=\(.value.container_name)"
  ' <<<"$config"
)"
[[ -z "$invalid_container_names" ]] \
  || fail "unexpected container names: ${invalid_container_names//$'\n'/, }"

db_volume_key="$(
  jq -r '.services.db.volumes[] | select(.type == "volume") | .source' <<<"$config"
)"
db_volume_target="$(
  jq -r '.services.db.volumes[] | select(.type == "volume") | .target' <<<"$config"
)"
db_image="$(jq -r '.services.db.image // empty' <<<"$config")"

[[ "$db_image" == "postgres:18-bookworm" ]] \
  || fail "database image is '$db_image', expected 'postgres:18-bookworm'"
[[ "$db_volume_key" == "postgres_data" ]] \
  || fail "database volume key is '$db_volume_key', expected 'postgres_data'"
[[ "$db_volume_target" == "/var/lib/postgresql" ]] \
  || fail "PostgreSQL 18 volume target is '$db_volume_target', expected '/var/lib/postgresql'"

if [[ "$mode" == "production" ]]; then
  [[ "$instance" == "production" ]] \
    || fail "production must use the 'production' Compose instance"
  actual_volume_name="$(jq -r '.volumes.postgres_data.name // empty' <<<"$config")"
  [[ "$actual_volume_name" == "besedy_production_postgres" ]] \
    || fail "database volume is '$actual_volume_name', expected 'besedy_production_postgres'"
  jq -e '.volumes.postgres_data.external == true' <<<"$config" >/dev/null \
    || fail "production database volume must be external"
else
  expected_volume="besedy_${instance}_postgres"
  actual_volume_name="$(jq -r '.volumes.postgres_data.name // empty' <<<"$config")"
  [[ "$actual_volume_name" == "$expected_volume" ]] \
    || fail "database volume is '$actual_volume_name', expected '$expected_volume'"
fi
