"""The live site check must notice what a deploy or host mistake breaks.

A small local HTTP server stands in for the site. The nightly E2E workflow runs
the same script against the real test stack.
"""

import json
import os
import shutil
import subprocess
import threading
from collections.abc import Callable, Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

PROJECT_ROOT = Path(__file__).resolve().parents[1]
SCRIPT = PROJECT_ROOT / "scripts" / "check_live_site.sh"
COMMIT = "a" * 40
WEB_VERSION = f"web-v2-{'b' * 40}"
INTERNAL_ROUTE = "/api/internal/correction/training-export"
SCRIPT_FILE = "/_next/static/chunks/app.js"
OAUTH_SERVER = "/.well-known/oauth-authorization-server/api/auth"
OAUTH_RESOURCE = "/.well-known/oauth-protected-resource/api/mcp"

requires_node = pytest.mark.skipif(shutil.which("node") is None, reason="requires node")


class Site:
    """Answers GET and POST from a table; `set` replaces one answer."""

    def __init__(self) -> None:
        self.pages: dict[str, tuple[int, dict[str, str], str]] = {}
        # Answers given once, before the ones in `pages`.
        self.first: dict[str, tuple[int, dict[str, str], str]] = {}
        self.requests: list[tuple[str, str]] = []
        site = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                site.requests.append((self.command, self.path))
                self.rfile.read(int(self.headers.get("Content-Length") or 0))
                status, headers, body = site.first.pop(
                    self.path, None) or site.pages.get(self.path, (404, {}, "{}"))
                self.send_response(status)
                for name, value in {"Content-Length": str(len(body.encode())), **headers}.items():
                    self.send_header(name, value)
                self.end_headers()
                self.wfile.write(body.encode())

            do_POST = do_GET  # noqa: N815

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                return

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, args=(0.05,), daemon=True).start()

    def set(self, path: str, body: object, content_type: str = "application/json",
            status: int = 200, **headers: str) -> None:
        text = body if isinstance(body, str) else json.dumps(body)
        named = {name.replace("_", "-"): value for name, value in headers.items()}
        self.pages[path] = (status, {"Content-Type": content_type, **named}, text)


@pytest.fixture
def site() -> Iterator[Site]:
    """A healthy production site, except that it is served over plain http."""
    site = Site()
    site.set("/api/health", {"status": "ok", "catalogProjection": {"status": "ready"}})
    site.set("/api/version",
             {"commit": COMMIT, "webVersion": WEB_VERSION, "environment": "production"})
    site.set("/auth/signin",
             f'<link rel="stylesheet" href="/_next/static/chunks/app.css"/>'
             f'<script>self.__next_f.push([1,"[\\"{SCRIPT_FILE}\\"]"])</script>',
             "text/html; charset=utf-8", Content_Security_Policy="default-src 'self'",
             X_Frame_Options="DENY", X_Content_Type_Options="nosniff",
             Referrer_Policy="strict-origin-when-cross-origin", Permissions_Policy="camera=()",
             Strict_Transport_Security="max-age=31536000")
    site.set("/_next/static/chunks/app.css", "", "text/css; charset=UTF-8")
    site.set(SCRIPT_FILE, "", "application/javascript; charset=UTF-8")
    site.set("/sw.js", f'self.__BESEDY_WEB_VERSION = "{WEB_VERSION}";\n',
             "application/javascript; charset=UTF-8")
    site.set("/manifest.webmanifest", {"start_url": "/catalog"}, "application/manifest+json")
    site.set("/api/archive", {"error": "Authentication required"}, status=401)
    site.set(INTERNAL_ROUTE, {"error": "API route not found"}, status=404)
    site.set(OAUTH_SERVER, {"issuer": f"{site.url}/api/auth"})
    site.set(OAUTH_RESOURCE, {"resource": f"{site.url}/api/mcp"})
    yield site
    site.server.shutdown()
    site.server.server_close()


def run_check(*args: str, script: Path = SCRIPT, **env: str) -> tuple[int, list[str]]:
    result = subprocess.run(
        ["bash", str(script), "--wait", "0", *args],
        env={**os.environ, "ALERT_EMAIL": "", **env}, capture_output=True, text=True, check=False,
    )
    return result.returncode, result.stdout.splitlines()


def failures(lines: list[str]) -> list[str]:
    return [line.removeprefix("FAIL  ") for line in lines if line.startswith("FAIL  ")]


def test_healthy_site_fails_only_for_the_plain_http_of_this_server(site: Site) -> None:
    code, lines = run_check(site.url, COMMIT)

    assert failures(lines) == [f"address is not https: {site.url}"]
    assert code == 1
    assert len(lines) == 15
    assert {method for method, _ in site.requests} == {"GET"}


def test_test_stack_passes_without_what_only_production_has(site: Site) -> None:
    site.set("/api/version",
             {"commit": "unknown", "webVersion": "unknown", "environment": "test"})
    site.set("/sw.js", 'self.__BESEDY_WEB_VERSION = "unknown";', "application/javascript")
    status, headers, body = site.pages["/auth/signin"]
    del headers["Strict-Transport-Security"]
    site.pages["/auth/signin"] = (status, headers, body)

    code, lines = run_check("--test-stack", site.url)
    assert (code, failures(lines)) == (0, [])

    # Without the option the same site is not accepted as production.
    _, lines = run_check(site.url)
    assert failures(lines)[1:] == [
        "environment is 'test', expected 'production'",
        "web version is unknown",
        "sign-in page lacks security headers: strict-transport-security",
    ]


BREAKAGES: dict[str, tuple[Callable[[Site], None], str]] = {
    "degraded health behind HTTP 200": (
        lambda site: site.set("/api/health",
                              {"status": "degraded", "catalogProjection": {"status": "degraded"}}),
        "health: /api/health answers HTTP 200 (application/json), status 'degraded', catalog projection 'degraded'"),
    "catalog sync that never finishes": (
        lambda site: site.set("/api/health",
                              {"status": "ok", "catalogProjection": {"status": "running"}}),
        "health: /api/health answers HTTP 200 (application/json), status 'ok', catalog projection 'running'"),
    "another commit": (
        lambda site: site.set("/api/version", {"commit": "c" * 40, "webVersion": WEB_VERSION,
                                               "environment": "production"}),
        f"deployed commit is '{'c' * 40}', expected {COMMIT}"),
    "missing static file": (
        lambda site: site.set(SCRIPT_FILE, "Not Found", "text/plain", status=404),
        "static files of the sign-in page: 1 of 2 load, not {url}" + SCRIPT_FILE
        + " (HTTP 404 text/plain, curl exit 0)"),
    "error page in place of a static file": (
        lambda site: site.set(SCRIPT_FILE, "<html>", "text/html"),
        "static files of the sign-in page: 1 of 2 load, not {url}" + SCRIPT_FILE
        + " (HTTP 200 text/html, curl exit 0)"),
    "static file that breaks off": (
        lambda site: site.set(SCRIPT_FILE, "half", "application/javascript", Content_Length="1000"),
        "static files of the sign-in page: 1 of 2 load, not {url}" + SCRIPT_FILE
        + " (HTTP 200 application/javascript, curl exit 18)"),
    "service worker of an older build": (
        lambda site: site.set("/sw.js", 'self.__BESEDY_WEB_VERSION = "web-v2-old";',
                              "application/javascript"),
        f"service worker is not from web version '{WEB_VERSION}'"),
    "manifest lost": (
        lambda site: site.set("/manifest.webmanifest", "", "text/html", status=404),
        "web manifest: /manifest.webmanifest answers HTTP 404 (text/html)"),
    "protected API open": (
        lambda site: site.set("/api/archive", {"id": "20260101_000000"}),
        "protected API: /api/archive answers HTTP 200 (application/json), expected 401"),
    "internal route reachable": (
        lambda site: site.set(INTERNAL_ROUTE, {"error": "unauthorized"}, status=401),
        f"internal route: {INTERNAL_ROUTE} answers HTTP 401 (application/json), expected 404"),
    "MCP metadata with another public address": (
        lambda site: site.set(OAUTH_SERVER, {"issuer": "http://localhost:3000/api/auth"}),
        f"MCP metadata: {OAUTH_SERVER} answers HTTP 200 (application/json), .issuer is "
        "'http://localhost:3000/api/auth', expected '{url}/api/auth'"),
}


@pytest.mark.parametrize("breakage", BREAKAGES)
def test_each_breakage_is_the_only_new_failure(site: Site, breakage: str) -> None:
    break_site, expected = BREAKAGES[breakage]
    break_site(site)

    code, lines = run_check(site.url, COMMIT)

    # The first failure is the plain http address of this server.
    assert failures(lines)[1:] == [expected.replace("{url}", site.url)]
    assert code == 1


def test_waits_for_a_site_that_has_just_started(site: Site) -> None:
    ready = site.pages["/api/health"]
    site.set("/api/health", {"status": "ok", "catalogProjection": {"status": "running"}})
    site.first["/api/health"] = site.pages["/api/health"]
    site.pages["/api/health"] = ready

    _, lines = run_check(site.url, "--wait", "20")

    assert "ok    health is ok, catalog projection ready" in lines
    assert site.requests[:2] == [("GET", "/api/health")] * 2


def test_unreachable_site_fails_every_check(site: Site) -> None:
    site.server.shutdown()
    site.server.server_close()

    code, lines = run_check("--test-stack", site.url)

    assert code == 1
    assert len(failures(lines)) == len(lines) - 1 == 9
    assert lines[-1].startswith("Live site check FAILED: 9 of 9 checks")


def test_the_probed_internal_route_answers_get() -> None:
    # Otherwise the 404 would come from the missing route, not from the filter.
    route = PROJECT_ROOT / "web/src/app" / INTERNAL_ROUTE.lstrip("/") / "route.ts"

    assert "export async function GET(" in route.read_text(encoding="utf-8")
    assert f"internal_route={INTERNAL_ROUTE}\n" in SCRIPT.read_text(encoding="utf-8")


def test_failure_is_mailed_only_when_an_address_is_set(site: Site, tmp_path: Path) -> None:
    mail = tmp_path / "mail"
    sendmail = tmp_path / "sendmail"
    sendmail.write_text(f'#!/bin/bash\n{{ echo "To: $1"; cat; }} >"{mail}"\n')
    sendmail.chmod(0o755)
    path = f"{tmp_path}:{os.environ['PATH']}"

    run_check(site.url, PATH=path)
    assert not mail.exists()

    run_check(site.url, PATH=path, ALERT_EMAIL="owner@example.test")
    text = mail.read_text()
    assert text.startswith("To: owner@example.test\nSubject: [Besedy] Live site check failed")
    assert f"FAIL  address is not https: {site.url}\n" in text


@pytest.fixture
def host(site: Site, tmp_path: Path) -> Callable[[], list[str]]:
    """Runs the host part with the web container replaced by a local node.

    The container's `pg` returns one row with host paths of the playback files;
    search and the jobs API are answered by the site's server.
    """
    scripts = tmp_path / "scripts"
    scripts.mkdir()
    for name in ("check_live_site.sh", "production_web_env.sh", "resolve_web_env_file.sh"):
        shutil.copy(PROJECT_ROOT / "scripts" / name, scripts)
    audio = tmp_path / "audio"
    audio.mkdir()
    row = {"compressed_path": "/srv/besedy/audio/a.webm",
           "compressed_aac_path": "/srv/besedy/audio/a.m4a"}
    for path in row.values():
        (audio / Path(path).name).write_text("audio")
    pg = tmp_path / "node_modules" / "pg"
    pg.mkdir(parents=True)
    (pg / "index.js").write_text(
        "exports.Client = class { async connect() {} async end() {}"
        f" async query() {{ return {{ rows: [{json.dumps(row)}] }}; }} }};\n"
    )
    wrapper = scripts / "run_web_compose.sh"
    wrapper.write_text(
        '[ "$1 $2 $3 $4 $5" = "production exec -T web node" ] || exit 9\n'
        f'cd "{tmp_path}" && shift 4 && exec "$@"\n'
    )
    env_file = tmp_path / "web.env.prod"
    env_file.write_text(f"AUTH_URL={site.url}\nBESEDY_MCP_ENABLED=true\n")
    site.set("/resolve", {"colbert_index_dir": "/data/state/rag_colbert/index/colbert_index"})
    site.set("/health", {"ready": True})

    def run() -> list[str]:
        _, lines = run_check(
            "--host", script=scripts / "check_live_site.sh",
            BESEDY_WEB_ENV_PROD=str(env_file),
            BESEDY_PATH_MAPPINGS=f"/srv=/nowhere,/srv/besedy/audio={audio}",
            RAG_COLBERT_URL=f"{site.url}/query", JOBS_API_BASE_URL=site.url,
        )
        return lines

    return run


@requires_node
def test_host_part_checks_files_search_and_jobs_behind_the_production_address(
    site: Site, host: Callable[[], list[str]]
) -> None:
    lines = host()

    assert failures(lines) == [f"address is not https: {site.url}"]
    assert sorted(lines[-4:-1]) == [
        "ok    2 playback file(s) of the newest published primary recording are readable",
        "ok    jobs API is ready",
        "ok    search service answers and has a usable index",
    ]


@requires_node
def test_host_part_names_each_broken_service(
    site: Site, host: Callable[[], list[str]], tmp_path: Path
) -> None:
    (tmp_path / "audio" / "a.m4a").unlink()
    site.set("/resolve", {"error": "No valid ColBERT bundle found"}, status=404)
    site.set("/health", {"ready": False})
    # The production env enables MCP, so a missing document is a failure here.
    del site.pages[OAUTH_RESOURCE]

    found = failures(host())

    assert found[1] == (
        f"MCP metadata: {OAUTH_RESOURCE} answers HTTP 404 (no content type), "
        f".resource is 'null', expected '{site.url}/api/mcp'"
    )
    assert sorted(found[2:]) == [
        "jobs API: the service is not ready",
        f"playback files: ENOENT: no such file or directory, open '{tmp_path}/audio/a.m4a'",
        f"search: {site.url}/resolve answers HTTP 404 "
        '{"error": "No valid ColBERT bundle found"}',
    ]


def test_host_part_fails_when_the_web_container_cannot_be_entered(
    host: Callable[[], list[str]], tmp_path: Path
) -> None:
    (tmp_path / "scripts" / "run_web_compose.sh").write_text("exit 1\n")

    assert failures(host())[-1] == "checks inside the web container: 0 of 3 finished"


def test_host_part_fails_when_the_web_container_stops_halfway(
    host: Callable[[], list[str]], tmp_path: Path
) -> None:
    (tmp_path / "scripts" / "run_web_compose.sh").write_text(
        "echo 'ok    jobs API is ready'\nexit 137\n"
    )

    assert failures(host())[-1] == "checks inside the web container: 1 of 3 finished"


@pytest.mark.skipif(shutil.which("just") is None, reason="requires just")
@pytest.mark.parametrize(
    ("recipe", "steps"),
    [
        ("prod-deploy", ["prod-build", "prod-apply"]),
        ("prod-deploy-with-jobs", ["prod-build", "jobs-prod-build", "_prod-apply-with-jobs"]),
    ],
)
def test_failed_check_after_a_deploy_is_loud_and_undoes_nothing(
    tmp_path: Path, recipe: str, steps: list[str]
) -> None:
    # A copy without the scripts, so that no step can reach a real deployment.
    shutil.copy(PROJECT_ROOT / "Justfile", tmp_path)
    just = shutil.which("just")
    calls = tmp_path / "calls"
    for command, body in {
        "git": f"echo {COMMIT}",
        "just": f"""
            echo "$*" >>"{calls}"
            case "$1" in
                _prod-check-deployed) exec "{just}" "$@" ;;
                prod-check) exit 1 ;;
            esac
        """,
    }.items():
        (tmp_path / command).write_text(f"#!/bin/bash\n{body}\n")
        (tmp_path / command).chmod(0o755)

    # A login shell, as the Justfile sets, could reorder PATH and skip the stubs.
    result = subprocess.run(
        [str(just), "--shell", "bash", "--shell-arg", "-c", recipe], cwd=tmp_path,
        env={**os.environ, "PATH": f"{tmp_path}:{os.environ['PATH']}"},
        capture_output=True, text=True, check=False,
    )

    assert calls.read_text().splitlines() == [
        *steps, f"_prod-check-deployed {COMMIT}", f"prod-check {COMMIT}"
    ]
    assert result.returncode != 0
    assert "The deploy itself has completed and nothing was rolled back" in result.stderr
