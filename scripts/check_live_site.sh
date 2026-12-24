#!/usr/bin/env bash
# Read-only check that a deployed site really works, one line per check. See
# docs/web/operations.md#live-site-check.
#
# Usage:
#   check_live_site.sh <base-url> [expected-commit]
#       Public part, from any machine: anonymous GET requests only.
#   check_live_site.sh --host [expected-commit]
#       On the production host: the same for AUTH_URL of the production env,
#       then what only the web container can see (files, search, jobs API).
#
# Options:
#   --wait <seconds>  How long a just started site may take to become ready
#                     (default 90).
#   --test-stack      The site is the local test stack: environment "test" over
#                     plain http. With --host, only the playback files are
#                     checked, because that stack has no search or jobs API.
#
# Every check runs even after a failure; the exit status is 1 if any failed.
# With ALERT_EMAIL set, a failure is also mailed through sendmail.

set -uo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# A route that answers GET, so that 404 means the hostname filter in
# web/src/proxy.ts hid it. A POST-only route would prove nothing.
internal_route=/api/internal/correction/training-export

usage() {
  sed -n '5,20s/^# \{0,1\}//p' "${BASH_SOURCE[0]}" >&2
  exit 2
}

stack=production
host=false
wait_seconds=90
base_url=""
expected_commit=""
while (( $# > 0 )); do
  case "$1" in
    --host) host=true ;;
    --test-stack) stack="test" ;;
    --wait) [[ "${2:-}" =~ ^[0-9]+$ ]] || usage; wait_seconds="$2"; shift ;;
    http://* | https://*) base_url="${1%/}" ;;
    *) [[ "$1" =~ ^[0-9a-f]{7,40}$ ]] || usage; expected_commit="$1" ;;
  esac
  shift
done

tmp="$(mktemp -d)" || exit 2
trap 'rm -rf "$tmp"' EXIT

checks=0
failures=0
report=""

record() {
  checks=$((checks + 1))
  printf '%s\n' "$1"
  report+="$1"$'\n'
}
ok() { record "ok    $1"; }
fail() { failures=$((failures + 1)); record "FAIL  $1"; }

finish() {
  if (( failures == 0 )); then
    echo "Live site check passed: $checks checks of ${base_url:-the site}"
    exit 0
  fi
  local summary="Live site check FAILED: $failures of $checks checks of ${base_url:-the site}"
  echo "$summary"
  if [[ -n "${ALERT_EMAIL:-}" ]]; then
    {
      echo "Subject: [Besedy] Live site check failed - $(date +%Y-%m-%d)"
      echo "Content-Type: text/plain; charset=utf-8"
      echo ""
      echo "$summary"
      echo ""
      printf '%s' "$report"
    } | sendmail "$ALERT_EMAIL" || echo "Could not mail the failure to $ALERT_EMAIL" >&2
  fi
  exit 1
}

# fetch <path> [curl options]: leaves $status, $content_type, $problem (what to
# print when the answer is wrong), $tmp/headers and $tmp/body.
fetch() {
  local path="$1" result
  shift
  : >"$tmp/headers"
  : >"$tmp/body"
  result="$(curl -sS --connect-timeout 5 --max-time 20 --retry 2 "$@" -D "$tmp/headers" \
    -o "$tmp/body" -w '%{http_code} %{content_type}' "$base_url$path" 2>"$tmp/error")"
  status="${result%% *}"
  content_type="${result#* }"
  problem="$path answers HTTP $status (${content_type:-no content type})"
  [[ "$status" != 000 ]] || problem="$path: $(tail -n 1 "$tmp/error")"
}

body_field() { jq -r "$1" "$tmp/body" 2>/dev/null; }

has_header() { grep -qi "^$1:" "$tmp/headers"; }

check_https() {
  if [[ "$base_url" == https://* ]]; then
    ok "address uses https"
  else
    fail "address is not https: $base_url"
  fi
}

# /api/health answers 200 also when the last catalog sync failed ("degraded"),
# and the sync still runs for a while after a start.
check_health() {
  local deadline=$((SECONDS + wait_seconds)) health projection
  while :; do
    fetch /api/health
    health="$(body_field .status)"
    projection="$(body_field .catalogProjection.status)"
    if [[ "$status $health" == "200 ok" && "$projection" =~ ^(ready|disabled)$ ]]; then
      ok "health is ok, catalog projection $projection"
      return
    fi
    # Only a restart ends "degraded", so waiting would not help.
    if [[ "$health" == degraded ]] || (( SECONDS >= deadline )); then break; fi
    sleep 2
  done
  fail "health: $problem, status '${health:-none}', catalog projection '${projection:-none}'"
}

check_version() {
  fetch /api/version
  local commit environment
  commit="$(body_field .commit)"
  web_version="$(body_field .webVersion)"
  environment="$(body_field .environment)"
  if [[ "$status" != 200 || -z "$environment" ]]; then
    fail "version: $problem"
    return
  fi
  if [[ "$environment" == "$stack" ]]; then
    ok "environment is $environment"
  else
    fail "environment is '$environment', expected '$stack'"
  fi
  # Test images are built without version metadata.
  if [[ "$web_version" != unknown || "$stack" == test ]]; then
    ok "web version is $web_version"
  else
    fail "web version is unknown"
  fi
  if [[ -n "$expected_commit" ]]; then
    if [[ "$commit" == "$expected_commit"* ]]; then
      ok "deployed commit is $commit"
    else
      fail "deployed commit is '$commit', expected $expected_commit"
    fi
  fi
}

check_sign_in_page() {
  fetch /auth/signin
  if [[ "$status" != 200 || "$content_type" != text/html* ]]; then
    fail "sign-in page: $problem"
    return
  fi
  ok "sign-in page loads"

  local name missing="" headers=(content-security-policy x-frame-options
    x-content-type-options referrer-policy permissions-policy)
  # Sent only by production (addSecurityHeaders in web/src/proxy.ts).
  [[ "$stack" == test ]] || headers+=(strict-transport-security)
  for name in "${headers[@]}"; do
    has_header "$name" || missing+=" $name"
  done
  if [[ -z "$missing" ]]; then
    ok "sign-in page sends the security headers"
  else
    fail "sign-in page lacks security headers:$missing"
  fi

  check_static_files
}

# Every file the page in $tmp/body refers to, in tags and in inline data alike.
check_static_files() {
  local file code exit_code type expected count=0 loaded=0 bad="" transfers=()
  while IFS= read -r file; do
    count=$((count + 1))
    transfers+=(-o /dev/null "$base_url$file")
  done < <(grep -oE '/_next/static/[^][:space:]"'\''\\<>()]+' "$tmp/body" | sort -u)
  if (( count == 0 )); then
    fail "static files: the sign-in page refers to none"
    return
  fi
  while read -r code exit_code file type; do
    case "$file" in
      *.js) expected=javascript ;;
      *.css) expected=text/css ;;
      *.woff2) expected=font/woff2 ;;
      *) expected="" ;;
    esac
    # A transfer that breaks off has already received its 200.
    if [[ "$code $exit_code" == "200 0" && "$type" == *"$expected"* ]]; then
      loaded=$((loaded + 1))
    else
      bad+=" $file (HTTP $code $type, curl exit $exit_code)"
    fi
  done < <(curl -sS --globoff --connect-timeout 5 --max-time 20 --retry 2 \
    -w '%{http_code} %{exitcode} %{url_effective} %{content_type}\n' "${transfers[@]}" 2>/dev/null)
  if (( loaded == count )); then
    ok "all $count static files of the sign-in page load"
  else
    fail "static files of the sign-in page: $loaded of $count load, not$bad"
  fi
}

check_service_worker() {
  fetch /sw.js
  if [[ "$status" != 200 || "$content_type" != *javascript* ]]; then
    fail "service worker: $problem"
  elif ! grep -qF "self.__BESEDY_WEB_VERSION = \"$web_version\";" "$tmp/body"; then
    # The image build stamps it; a stale copy means a cache in front of the site.
    fail "service worker is not from web version '$web_version'"
  else
    ok "service worker loads and is from the same web version"
  fi
}

check_manifest() {
  fetch /manifest.webmanifest
  if [[ "$status" == 200 && "$content_type" == application/manifest+json* &&
    -n "$(body_field '.start_url // empty')" ]]; then
    ok "web manifest loads"
  else
    fail "web manifest: $problem"
  fi
}

check_protected_api() {
  fetch /api/archive
  if [[ "$status" == 401 ]]; then
    ok "protected API refuses a request without sign-in"
  else
    fail "protected API: $problem, expected 401"
  fi
}

check_internal_route() {
  if [[ "$stack" == test ]]; then
    # The filter lets localhost through, so ask under a public name.
    fetch "$internal_route" -H "Host: besedy.example"
  else
    fetch "$internal_route"
  fi
  if [[ "$status" == 404 ]]; then
    ok "internal routes are hidden under the public host"
  else
    fail "internal route: $problem, expected 404"
  fi
}

# check_oauth_document <path> <field> <expected value>
check_oauth_document() {
  fetch "/.well-known/$1"
  local value
  value="$(body_field "$2")"
  if [[ "$status" == 200 && "$value" == "$3" ]]; then
    ok "MCP metadata $1 names $value"
  elif [[ "$status" == 404 && "$mcp" == unknown ]]; then
    ok "MCP metadata $1 is absent, which is right only if MCP is off"
  elif [[ "$status" == 404 && "$mcp" != true ]]; then
    ok "MCP metadata $1 is absent, MCP is off"
  else
    fail "MCP metadata: $problem, $2 is '$value', expected '$3'"
  fi
}

# Runs with node inside the web container and prints "ok" or "FAIL" lines.
container_checks() {
  cat <<'JS'
const { open } = require("node:fs/promises");
const { Client } = require("pg");

const [, , stack, waitSeconds] = process.argv;
const deadline = Date.now() + Number(waitSeconds) * 1000;
const env = (name) => (process.env[name] ?? "").trim();

// Catalog rows hold host paths; same rule as rewritePath in
// web/src/lib/security/path-validation.ts: the longest matching prefix wins.
function containerPath(file) {
  const mappings = env("BESEDY_PATH_MAPPINGS")
    .split(",")
    .filter((mapping) => mapping.includes("="))
    .map((mapping) => {
      const at = mapping.indexOf("=");
      return [mapping.slice(0, at), mapping.slice(at + 1)].map((side) =>
        side.trim().replace(/\/+$/, ""),
      );
    })
    .sort((a, b) => b[0].length - a[0].length);
  const match = mappings.find(([from]) => file.startsWith(`${from}/`));
  return match ? match[1] + file.slice(match[0].length) : file;
}

// The recording added last among those a listener can open.
async function playbackFiles() {
  const db = new Client({ connectionString: env("DATABASE_URL") });
  await db.connect();
  let row;
  try {
    ({ rows: [row] } = await db.query(
      `SELECT ce.compressed_path, ce.compressed_aac_path
         FROM catalog_event_recording cer
         JOIN catalog_event e
           ON e.id = cer.event_id AND e.workflow_group_id = cer.workflow_group_id
         JOIN catalog_entry ce
           ON ce.audio_hash = cer.audio_hash AND ce.workflow_group_id = cer.workflow_group_id
        WHERE cer.workflow_group_id = $1
          AND cer.is_primary AND e.released AND ce.is_actionable AND ce.is_published
        ORDER BY cer.created_at DESC, cer.audio_hash
        LIMIT 1`,
      [env("BESEDY_ARCHIVE_ID")],
    ));
  } finally {
    await db.end();
  }
  if (!row?.compressed_path) throw new Error("no published primary recording with audio");
  const files = [row.compressed_path, row.compressed_aac_path].filter(Boolean);
  for (const file of files.map(containerPath)) {
    const handle = await open(file);
    try {
      const { bytesRead } = await handle.read(Buffer.alloc(1), 0, 1, 0);
      if (bytesRead === 0) throw new Error(`${file} is empty`);
    } finally {
      await handle.close();
    }
  }
  return `${files.length} playback file(s) of the newest published primary recording are readable`;
}

async function getJson(url, init) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${url} answers HTTP ${response.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

// The question the web app asks before every search. It is a POST, but the
// service only looks up and validates the index; no query is run.
async function searchIndex() {
  const { colbert_index_dir: index } = await getJson(new URL("/resolve", env("RAG_COLBERT_URL")), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(
      env("RAG_COLBERT_INDEX_DIR")
        ? { explicit_index_dir: env("RAG_COLBERT_INDEX_DIR") }
        : {
            workflow_group_id: env("BESEDY_ARCHIVE_ID"),
            backend_key: env("RAG_BACKEND_KEY"),
            colbert_model: env("RAG_COLBERT_MODEL"),
            colbert_root_dir: env("RAG_COLBERT_ROOT_DIR"),
          },
    ),
  });
  if (!index) throw new Error("the service names no index");
  return "search service answers and has a usable index";
}

async function jobsApi() {
  const { ready } = await getJson(new URL("/health", env("JOBS_API_BASE_URL")));
  if (ready !== true) throw new Error("the service is not ready");
  return "jobs API is ready";
}

async function check(name, run) {
  for (;;) {
    try {
      console.log(`ok    ${await run()}`);
      return;
    } catch (error) {
      if (Date.now() >= deadline) {
        const reason = error.cause?.code ?? (error.message || error.code);
        console.log(`FAIL  ${name}: ${reason}`.replace(/\s*\n\s*/g, " "));
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
}

Promise.all([
  check("playback files", playbackFiles),
  ...(stack === "test" ? [] : [check("search", searchIndex), check("jobs API", jobsApi)]),
]);
JS
}

check_host() {
  local line lines=0 expected=3
  [[ "$stack" != test ]] || expected=1
  while IFS= read -r line; do
    case "$line" in
      "ok    "*) ok "${line#ok    }" ;;
      "FAIL  "*) fail "${line#FAIL  }" ;;
      *) continue ;;
    esac
    lines=$((lines + 1))
  done < <(container_checks | bash "$script_dir/run_web_compose.sh" "$stack" \
    exec -T web node - "$stack" "$wait_seconds")
  # Fewer lines mean that the container stopped before every check had answered.
  (( lines == expected )) ||
    fail "checks inside the web container: $lines of $expected finished"
}

mcp=unknown
if [[ "$host" == true && "$stack" == production ]]; then
  [[ -z "$base_url" ]] || usage
  # Read in a subshell: the file also holds the production secrets.
  settings="$(
    . "$script_dir/production_web_env.sh" && load_production_web_env &&
      printf '%s %s' "${AUTH_URL:?is not set in $env_file}" "${BESEDY_MCP_ENABLED:-false}"
  )" || { fail "the production env file cannot be used"; finish; }
  base_url="${settings%% *}"
  base_url="${base_url%/}"
  mcp="$(tr '[:upper:]' '[:lower:]' <<<"${settings#* }")"
fi
[[ -n "$base_url" ]] || usage

web_version=""
[[ "$stack" == test ]] || check_https
check_health
check_version
check_sign_in_page
check_service_worker
check_manifest
check_protected_api
check_internal_route
check_oauth_document oauth-authorization-server/api/auth .issuer "$base_url/api/auth"
check_oauth_document oauth-protected-resource/api/mcp .resource "$base_url/api/mcp"
[[ "$host" == false ]] || check_host
finish
