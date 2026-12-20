"""Guardrails for production web deployment hardening."""

import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

PROJECT_ROOT = Path(__file__).resolve().parents[1]
JUSTFILE = PROJECT_ROOT / "Justfile"
WEB_COMPOSE = PROJECT_ROOT / "web" / "docker-compose.yml"
WEB_PROD_COMPOSE = PROJECT_ROOT / "web" / "docker-compose.production.yml"
WEB_COMPOSE_WRAPPER = PROJECT_ROOT / "scripts" / "run_web_compose.sh"
WEB_DOCKERFILE = PROJECT_ROOT / "web" / "Dockerfile"
WEB_DB_INIT_SCRIPT = PROJECT_ROOT / "web" / "init-db-users.sh"
WEB_MIGRATIONS = PROJECT_ROOT / "web" / "prisma" / "migrations"
# Extensions PostgreSQL marks trusted, which the non-superuser migrator may create.
TRUSTED_POSTGRES_EXTENSIONS = {"pgcrypto"}
CREATE_EXTENSION = re.compile(r"CREATE EXTENSION (?:IF NOT EXISTS )?\"?(\w+)", re.IGNORECASE)


def test_prod_migrate_restores_audit_log_delete_revoke_after_blanket_grant() -> None:
    justfile = JUSTFILE.read_text(encoding="utf-8")
    grant = "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public"
    revoke = "REVOKE DELETE ON TABLE public.audit_log FROM besedy_app"

    assert grant in justfile
    assert revoke in justfile
    assert justfile.index(grant) < justfile.index(revoke)


def test_production_recipes_do_not_require_removed_scanner_secret() -> None:
    justfile = JUSTFILE.read_text(encoding="utf-8")

    assert "SCAN_SECRET" not in justfile


def test_web_only_production_deploys_do_not_start_or_recreate_dependencies() -> None:
    justfile = JUSTFILE.read_text(encoding="utf-8")

    assert "{{ prod_compose }} up -d --no-deps --no-build --remove-orphans --wait web" in justfile
    assert "{{ prod_compose }} up -d --no-recreate --remove-orphans" in justfile


def test_rebuild_uses_the_verified_build_backup_migration_and_apply_path() -> None:
    justfile = JUSTFILE.read_text(encoding="utf-8")
    rebuild = justfile.split("\nprod-rebuild:", maxsplit=1)[1].split(
        "\n# Build the production", maxsplit=1
    )[0]
    assert rebuild.strip().splitlines() == [
        "just prod-build --no-cache", "    just prod-apply"
    ]


PRODUCTION_ENV = {
    "AUTH_URL": "https://example.test",
    "NEXT_PUBLIC_APP_URL": "https://example.test",
    "AUTH_SECRET": "test-auth-secret",
    "AUTH_GOOGLE_ID": "test-google-id",
    "AUTH_GOOGLE_SECRET": "test-google-secret",
    "DATABASE_URL": "postgresql://test.invalid/test",
    "VAPID_PUBLIC_KEY": "test-public-key",
    "NEXT_PUBLIC_VAPID_PUBLIC_KEY": "test-public-key",
    "VAPID_PRIVATE_KEY": "test-private-key",
}


def _validate_production_env(tmp_path, values):
    env_file = tmp_path / "web.env.prod"
    env_file.write_text("".join(f"{key}={value}\n" for key, value in values.items()))
    env = {key: value for key, value in os.environ.items() if key not in PRODUCTION_ENV}
    env["BESEDY_WEB_ENV_PROD"] = str(env_file)
    return subprocess.run(
        ["bash", "-euc", '. "$1"; load_production_web_env; validate_production_web_env',
         "bash", str(PROJECT_ROOT / "scripts/production_web_env.sh")],
        env=env, capture_output=True, text=True, check=False,
    )


def test_shared_production_env_accepts_valid_configuration(tmp_path):
    result = _validate_production_env(tmp_path, PRODUCTION_ENV)
    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize("missing", PRODUCTION_ENV)
def test_shared_production_env_requires_each_build_setting(tmp_path, missing):
    values = {key: value for key, value in PRODUCTION_ENV.items() if key != missing}
    result = _validate_production_env(tmp_path, values)
    assert result.returncode == 1
    assert f"Missing required env: {missing}" in result.stderr


@pytest.mark.parametrize("field", ["NEXT_PUBLIC_APP_URL", "NEXT_PUBLIC_VAPID_PUBLIC_KEY"])
def test_shared_production_env_refuses_mismatched_public_settings(tmp_path, field):
    result = _validate_production_env(tmp_path, {**PRODUCTION_ENV, field: "mismatch"})
    assert result.returncode == 1
    assert f"{field} must match" in result.stderr


def test_postgres_18_uses_its_parent_data_volume_in_every_environment() -> None:
    compose = WEB_COMPOSE.read_text(encoding="utf-8")

    assert "image: postgres:18-bookworm" in compose
    assert "image: postgres:18-alpine" in compose
    assert "- postgres_data:/var/lib/postgresql\n" in compose
    assert "/var/lib/postgresql/data" not in compose
    assert "POSTGRES_VERSION" not in compose


def _sql_extensions(text: str) -> set[str]:
    code = "\n".join(line.split("--", 1)[0] for line in text.splitlines())
    return {name.lower() for name in CREATE_EXTENSION.findall(code)}


def test_current_database_bootstrap_needs_no_extensions() -> None:
    migration_extensions: set[str] = set()
    for migration in sorted(WEB_MIGRATIONS.glob("*/migration.sql")):
        migration_extensions |= _sql_extensions(migration.read_text(encoding="utf-8"))
    init_extensions = _sql_extensions(WEB_DB_INIT_SCRIPT.read_text(encoding="utf-8"))

    assert migration_extensions == set()
    assert init_extensions == set()
    assert migration_extensions - TRUSTED_POSTGRES_EXTENSIONS <= init_extensions


def test_manual_backup_uses_container_shell_variables_and_retained_directory() -> None:
    justfile = JUSTFILE.read_text(encoding="utf-8")
    backup_recipe = justfile.split("prod-backup:", maxsplit=1)[1].split(
        "\n# Restore one retained", maxsplit=1
    )[0]

    assert "$$" not in backup_recipe
    assert 'FILENAME="/backups/deploy/besedy_deploy_${commit}_' in backup_recipe
    assert 'gzip -t "$ARCHIVE"' in backup_recipe


def test_production_builds_and_restore_keep_exact_rollback_artifacts() -> None:
    justfile = JUSTFILE.read_text(encoding="utf-8")
    production_compose = WEB_PROD_COMPOSE.read_text(encoding="utf-8")
    compose_wrapper = WEB_COMPOSE_WRAPPER.read_text(encoding="utf-8")
    dockerfile = WEB_DOCKERFILE.read_text(encoding="utf-8")

    assert "Refusing to build a production web image from a dirty worktree." in justfile
    assert 'docker image tag "${BESEDY_WEB_IMAGE:-besedy-web:prod}"' in justfile
    assert 'docker image tag "${BESEDY_JOBS_IMAGE:-besedy-jobs:prod}"' in justfile
    assert 'docker image tag "$jobs_image" "besedy-jobs:$GIT_COMMIT"' in justfile
    assert "skipping its rollback snapshot" in justfile
    assert "LABEL org.opencontainers.image.revision=${GIT_COMMIT}" in dockerfile
    assert 'image: ${BESEDY_WEB_IMAGE:-besedy-web:prod}' in production_compose
    assert "GIT_COMMIT WEB_VERSION BUILD_TIME BESEDY_WEB_IMAGE" in compose_wrapper
    assert 'CONFIRM_PROD_RESTORE="$backup"' in justfile
    assert 'dropdb --if-exists --force "$PGDATABASE"' in justfile
    assert 'createdb --owner="$PGUSER" "$PGDATABASE"' in justfile


def test_prod_apply_refuses_an_image_from_a_different_checkout_before_downtime() -> None:
    justfile = JUSTFILE.read_text(encoding="utf-8")
    apply_recipe = justfile.split("prod-apply:", maxsplit=1)[1].split(
        "\n# Full production web deployment", maxsplit=1
    )[0]

    label = 'org.opencontainers.image.revision'
    assert label in apply_recipe
    assert "load_production_web_env" in apply_recipe
    assert 'if [ "$image_commit" != "$git_commit" ]' in apply_recipe
    assert "Run just prod-build from this checkout before applying it." in apply_recipe
    assert apply_recipe.index(label) < apply_recipe.index("{{ prod_compose }} stop web\n")


def test_prod_build_reads_jobs_image_without_polluting_web_validation() -> None:
    justfile = JUSTFILE.read_text(encoding="utf-8")
    build_recipe = justfile.split("\nprod-build *args:", maxsplit=1)[1].split(
        "\n# Stop the web writer", maxsplit=1
    )[0]
    assert "resolve_jobs_env_file.sh production" in build_recipe
    assert "Missing production jobs env file" in build_recipe
    assert build_recipe.count('. "$jobs_env"') == 1
    assert build_recipe.index('jobs_image="$(') < build_recipe.index("cd web")
    assert build_recipe.index("validate_production_web_env") < build_recipe.index(
        'docker image inspect "$jobs_image"'
    )


def test_fresh_host_can_build_web_before_the_coordinated_jobs_build() -> None:
    justfile = JUSTFILE.read_text(encoding="utf-8")
    build_recipe = justfile.split("\nprod-build *args:", maxsplit=1)[1].split(
        "\n# Stop the web writer", maxsplit=1
    )[0]
    coordinated_recipe = justfile.split("prod-deploy-with-jobs:", maxsplit=1)[
        1
    ].split("\n# The same coordinated", maxsplit=1)[0]

    assert 'if docker image inspect "$jobs_image"' in build_recipe
    assert "exit 1" not in build_recipe.split(
        'if docker image inspect "$jobs_image"', maxsplit=1
    )[1]
    assert coordinated_recipe.index("just prod-build") < coordinated_recipe.index(
        "just jobs-prod-build"
    )
    assert coordinated_recipe.index("just jobs-prod-build") < coordinated_recipe.index(
        "just _prod-apply-with-jobs"
    )


def test_first_deploy_starts_the_database_before_the_pre_migration_backup() -> None:
    justfile = JUSTFILE.read_text(encoding="utf-8")
    # Slice at the next recipe header rather than at a comment that may be reworded.
    apply_recipe = justfile.split("\nprod-apply:", maxsplit=1)[1].split(
        "\nprod-deploy:", maxsplit=1
    )[0]
    start_db = "{{ prod_compose }} up -d --no-deps --no-recreate --wait db"

    assert start_db in apply_recipe
    assert apply_recipe.index(start_db) < apply_recipe.index("just prod-backup")


def _run_jobs_secret_check(tmp_path: Path, secret_line: str) -> subprocess.CompletedProcess[str]:
    jobs_env = tmp_path / "jobs.env.dev"
    jobs_env.write_text(f"JOBS_SERVICE_PORT=8390\n{secret_line}\n", encoding="utf-8")
    env = os.environ.copy()
    env["BESEDY_JOBS_ENV_DEV"] = str(jobs_env)
    return subprocess.run(
        ["just", "_jobs-secret-check", "development"],
        cwd=PROJECT_ROOT,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )


@pytest.mark.skipif(shutil.which("just") is None, reason="requires just")
def test_jobs_runtime_refuses_to_start_with_an_empty_service_secret(tmp_path: Path) -> None:
    result = _run_jobs_secret_check(tmp_path, "BESEDY_JOB_SERVICE_SECRET=")

    assert result.returncode == 1
    assert "BESEDY_JOB_SERVICE_SECRET is empty" in result.stderr
    assert str(tmp_path / "jobs.env.dev") in result.stderr


@pytest.mark.skipif(shutil.which("just") is None, reason="requires just")
def test_jobs_runtime_starts_with_a_configured_service_secret(tmp_path: Path) -> None:
    result = _run_jobs_secret_check(
        tmp_path, "BESEDY_JOB_SERVICE_SECRET=dev-jobs-service-secret-12345"
    )

    assert result.returncode == 0, result.stderr


def test_every_jobs_runtime_start_checks_the_service_secret_first() -> None:
    justfile = JUSTFILE.read_text(encoding="utf-8")
    expected = {
        "jobs-dev-up": "development",
        "jobs-test-up": "test",
        "jobs-prod-up": "production",
    }

    for recipe, mode in expected.items():
        assert f'\n{recipe}: (_jobs-secret-check "{mode}")\n' in justfile, recipe


JOBS_SERVICE = PROJECT_ROOT / "jobs-service"
JOBS_ENV_RESOLVER = PROJECT_ROOT / "scripts" / "resolve_jobs_env_file.sh"
# Template suffix -> resolver mode, for the three jobs runtimes.
JOBS_RUNTIMES = {"dev": "development", "test": "test", "prod": "production"}
COMPOSE_VARIABLE = re.compile(r"\$\{([A-Z0-9_]+)")
# Each jobs compose file defaults these to the runtime it belongs to. A template
# that assigned them would be a second source of truth for the same selection.
RUNTIME_SELECTORS = {
    "PREFECT_INGEST_WORK_POOL",
    "PREFECT_INGEST_DEPLOYMENT_NAME",
    "PREFECT_INGEST_FULL_DEPLOYMENT_NAME",
    "PREFECT_INGEST_REMOVE_DEPLOYMENT_NAME",
    "PREFECT_INGEST_REMOVE_FULL_DEPLOYMENT_NAME",
    "JOBS_SERVICE_HOST_PORT",
}
# Settings only the hardened production runtime reads.
PRODUCTION_ONLY_SETTINGS = {"JOBS_CONTAINER_UID", "JOBS_CONTAINER_GID", "PREFECT_API_AUTH_STRING"}


def _env_assignments(path: Path) -> dict[str, str]:
    return dict(
        line.split("=", 1)
        for line in path.read_text(encoding="utf-8").splitlines()
        if "=" in line and not line.lstrip().startswith("#")
    )


def _compose_variables(*paths: Path) -> set[str]:
    return {
        name
        for path in paths
        for name in COMPOSE_VARIABLE.findall(path.read_text(encoding="utf-8"))
    }


def _runtime_compose_files(env: str) -> list[Path]:
    files = [JOBS_SERVICE / f"docker-compose.jobs-{env}.yml"]
    return files


@pytest.mark.parametrize("env", sorted(JOBS_RUNTIMES))
def test_each_jobs_runtime_template_leaves_runtime_selection_to_compose(env: str) -> None:
    template = _env_assignments(JOBS_SERVICE / f".env.{env}.example")
    compose_files = _runtime_compose_files(env)
    compose = compose_files[0].read_text(encoding="utf-8")

    # Everything a template assigns is something its runtime reads.
    unread = template.keys() - _compose_variables(*compose_files)
    assert not unread, unread
    # The compose file alone selects each runtime's host-worker pool.
    shadowed = template.keys() & RUNTIME_SELECTORS
    assert not shadowed, shadowed
    assert f":-besedy-ingest-{env}}}" in compose


def test_jobs_runtime_templates_share_one_set_of_operator_settings() -> None:
    settings = {
        env: _env_assignments(JOBS_SERVICE / f".env.{env}.example").keys() for env in JOBS_RUNTIMES
    }

    # A setting added to one runtime template must reach the other two.
    assert settings["dev"] == settings["test"]
    assert settings["prod"] - settings["dev"] == PRODUCTION_ONLY_SETTINGS
    assert settings["dev"] <= settings["prod"]


def test_jobs_runtime_templates_carry_the_secret_of_their_web_template() -> None:
    web = PROJECT_ROOT / "web"
    for env in ("dev", "test"):
        jobs_secret = _env_assignments(JOBS_SERVICE / f".env.{env}.example")[
            "BESEDY_JOB_SERVICE_SECRET"
        ]
        web_secret = _env_assignments(web / f".env.{env}.example")["BESEDY_JOB_SERVICE_SECRET"]
        assert jobs_secret and jobs_secret == web_secret, env
    # Production never ships a secret; the operator generates one.
    assert _env_assignments(JOBS_SERVICE / ".env.prod.example")["BESEDY_JOB_SERVICE_SECRET"] == ""


def test_prefect_template_configures_only_the_control_plane() -> None:
    template = _env_assignments(JOBS_SERVICE / ".env.prefect.example")
    prefect_compose = JOBS_SERVICE / "docker-compose.prefect.yml"

    # The server image comes from the compose default so upgrades reach hosts;
    # a value copied from the template would pin the version that was current then.
    assert "PREFECT_IMAGE" not in template
    assert template.keys() <= _compose_variables(prefect_compose)
    assert "BESEDY_JOB_SERVICE_SECRET" not in template
    # The server URL is derived from the credentials prefect-postgres starts
    # with, so the template cannot ship a password that disagrees with it.
    assert "PREFECT_SERVER_DATABASE_CONNECTION_URL" not in template
    assert (
        "postgresql+asyncpg://${PREFECT_POSTGRES_USER:-prefect}:${PREFECT_POSTGRES_PASSWORD:-prefect}"
        "@prefect-postgres:5432/${PREFECT_POSTGRES_DB:-prefect}"
    ) in prefect_compose.read_text(encoding="utf-8")


def test_prefect_server_image_matches_client_pin() -> None:
    compose = (JOBS_SERVICE / "docker-compose.prefect.yml").read_text(encoding="utf-8")
    pyproject = (PROJECT_ROOT / "pyproject.toml").read_text(encoding="utf-8")
    dockerfile = (JOBS_SERVICE / "Dockerfile").read_text(encoding="utf-8")

    server_tags = set(re.findall(r"prefecthq/prefect:(\d+\.\d+\.\d+)-python(\d+\.\d+)\b", compose))
    client = re.search(r'"prefect(?:\[[^\]"]*\])?==(\d+\.\d+\.\d+)"', pyproject)
    jobs_python = set(re.findall(r"^FROM python:(\d+\.\d+)-slim", dockerfile, re.MULTILINE))

    assert client is not None
    assert len(jobs_python) == 1, "jobs-service/Dockerfile needs one `FROM python:X.Y-slim` version"
    # The server image must also run the Python the jobs image installs the client on.
    assert server_tags == {(client.group(1), next(iter(jobs_python)))}


@pytest.mark.parametrize(
    ("mode", "example"),
    [
        ("prefect", ".env.prefect.example"),
        ("development", ".env.dev.example"),
        ("test", ".env.test.example"),
        ("production", ".env.prod.example"),
    ],
)
def test_jobs_env_resolver_names_the_matching_template(
    tmp_path: Path, mode: str, example: str
) -> None:
    env = {
        name: value for name, value in os.environ.items() if not name.startswith("BESEDY_JOBS_ENV_")
    }
    env["HOME"] = str(tmp_path)
    env["XDG_CONFIG_HOME"] = str(tmp_path / ".config")
    result = subprocess.run(
        ["bash", str(JOBS_ENV_RESOLVER), mode],
        cwd=PROJECT_ROOT,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )

    assert result.returncode == 1
    assert str(JOBS_SERVICE / example) in result.stderr
    assert (JOBS_SERVICE / example).is_file()


def test_database_healthcheck_waits_for_the_tcp_listener() -> None:
    compose = WEB_COMPOSE.read_text(encoding="utf-8")

    assert "pg_isready -h 127.0.0.1 -U ${POSTGRES_USER:-besedy}" in compose


def test_database_maintenance_never_starts_the_one_shot_backup() -> None:
    justfile = JUSTFILE.read_text(encoding="utf-8")
    restore_recipe = justfile.split("prod-restore *args:", maxsplit=1)[1].split(
        "\n# Restore a retained database backup", maxsplit=1
    )[0]

    # Starting the one-shot service runs an unscheduled dump; the host job owns the schedule.
    assert "web backup" not in justfile
    assert "ps --services --status running backup" in restore_recipe
    assert "running production backup dump to finish before restoring" in restore_recipe


def test_rollback_restarts_the_exact_jobs_image() -> None:
    justfile = JUSTFILE.read_text(encoding="utf-8")

    assert 'BESEDY_JOBS_IMAGE="besedy-jobs:$commit" just jobs-prod-start' in justfile


def _maintenance_stack(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Run real maintenance recipes against an isolated, scripted Compose stack."""
    just = shutil.which("just")
    assert just
    shutil.copy(JUSTFILE, tmp_path)
    (tmp_path / "web").mkdir()
    scripts = tmp_path / "scripts"
    scripts.mkdir()
    (scripts / "production_web_env.sh").write_text("load_production_web_env() { :; }\n")
    calls = tmp_path / "calls"
    monkeypatch.setenv("CALLS", str(calls))
    monkeypatch.setenv("PATH", f"{tmp_path}:{os.environ['PATH']}")
    for command, body in {
        "just": f"""
            case "$1" in
                _prod-quiesce|_prod-start-verified) exec {just} "$@" ;;
                jobs-prod-check-idle) [ "$ALWAYS_IDLE" = 1 ] || [ "$(grep -c jobs-prod-check-idle "$CALLS")" = 1 ] ;;
            esac
        """,
        "git": 'printf "%040d\\n" 1',
        "docker": """case "$1" in
            image) printf '[{"Config":{"Labels":{"org.opencontainers.image.revision":"%040d"}}}]' 1 ;;
            exec) printf 'web-version' ;;
        esac""",
        "scripts/run_web_compose.sh": """
            case "$*" in
                *"--wait web") exit "$HEALTH" ;;
                *"/api/version") printf '{"commit":"%040d"}' "$REVISION" ;;
                *"ps "*) printf 'web' ;;
            esac
        """,
        "scripts/run_jobs_compose.sh": 'case "$*" in *"ps "*) printf jobs-api ;; esac',
    }.items():
        path = tmp_path / command
        path.write_text('#!/bin/bash\nprintf "%s\\n" "$*" >>"$CALLS"\n' + body + "\n")
        path.chmod(0o755)
    return Path(just)


def test_rollback_stops_before_restore_when_a_job_races_shutdown(tmp_path, monkeypatch):
    just = _maintenance_stack(tmp_path, monkeypatch)
    commit = "1" * 40
    backup = "deploy/besedy_deploy_test.sql.gz"
    monkeypatch.setenv("CONFIRM_PROD_ROLLBACK", f"{commit}:{backup}")
    result = subprocess.run([just, "_prod-rollback", commit, backup], cwd=tmp_path)
    calls = (tmp_path / "calls").read_text()
    assert result.returncode != 0
    assert calls.count("jobs-prod-check-idle") == 2
    assert calls.index("stop jobs-api") < calls.rindex("jobs-prod-check-idle")
    assert "start jobs-api" in calls and "start web" in calls
    assert "prod-backup" not in calls and "prod-restore" not in calls


@pytest.mark.parametrize(("health", "revision"), [(1, 1), (0, 2), (0, 1)])
def test_prod_apply_logs_only_healthy_expected_revision(tmp_path, monkeypatch, health, revision):
    just = _maintenance_stack(tmp_path, monkeypatch)
    monkeypatch.setenv("HEALTH", str(health))
    monkeypatch.setenv("REVISION", str(revision))
    result = subprocess.run([just, "prod-apply"], cwd=tmp_path)
    calls = (tmp_path / "calls").read_text()
    success = health == 0 and revision == 1
    assert "--wait web" in calls
    assert ("/api/version" in calls) == (health == 0)
    assert (result.returncode == 0) == success
    assert ("psql" in calls) == success
    assert calls.count("stop web") == (1 if success else 2)


@pytest.mark.parametrize("revision", [1, 2])
def test_rollback_verifies_web_before_restarting_jobs(tmp_path, monkeypatch, revision):
    just = _maintenance_stack(tmp_path, monkeypatch)
    commit = f"{1:040d}"
    backup = "deploy/besedy_deploy_test.sql.gz"
    monkeypatch.setenv("CONFIRM_PROD_ROLLBACK", f"{commit}:{backup}")
    monkeypatch.setenv("ALWAYS_IDLE", "1")
    monkeypatch.setenv("HEALTH", "0")
    monkeypatch.setenv("REVISION", str(revision))
    result = subprocess.run([just, "_prod-rollback", commit, backup], cwd=tmp_path)
    calls = (tmp_path / "calls").read_text()
    assert calls.index("prod-restore") < calls.index("/api/version")
    assert (result.returncode == 0) == (revision == 1)
    assert ("jobs-prod-start" in calls) == (revision == 1)
    assert calls.count("stop web") == (1 if revision == 1 else 2)
