"""Tests for the web environment-file resolver."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

from tests.helpers.linux_host_tools import requires_linux_host_tools

REPO_ROOT = Path(__file__).resolve().parent.parent
RESOLVER = REPO_ROOT / "scripts" / "resolve_web_env_file.sh"
COMPOSE_WRAPPER = REPO_ROOT / "scripts" / "run_web_compose.sh"
COMPOSE_VALIDATOR = REPO_ROOT / "scripts" / "validate_web_compose_config.sh"
KEY_CHECK = REPO_ROOT / "scripts" / "check_web_env_keys.sh"


@pytest.mark.parametrize(
    ("mode", "override_var", "example_name", "config_name"),
    [
        ("development", "BESEDY_WEB_ENV_DEV", ".env.dev.example", "web.env.dev"),
        ("production", "BESEDY_WEB_ENV_PROD", ".env.prod.example", "web.env.prod"),
        ("test", "BESEDY_WEB_ENV_TEST", ".env.test.example", "web.env.test"),
    ],
)
def test_missing_web_env_file_has_actionable_error(
    tmp_path: Path,
    mode: str,
    override_var: str,
    example_name: str,
    config_name: str,
) -> None:
    env = os.environ.copy()
    env["XDG_CONFIG_HOME"] = str(tmp_path / "config")
    env.pop("BESEDY_WEB_ENV_DEV", None)
    env.pop("BESEDY_WEB_ENV_PROD", None)
    env.pop("BESEDY_WEB_ENV_TEST", None)

    result = subprocess.run(
        ["bash", str(RESOLVER), mode],
        cwd=REPO_ROOT,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )

    assert result.returncode == 1
    assert override_var in result.stderr
    assert str(REPO_ROOT / "web" / example_name) in result.stderr
    assert str(tmp_path / "config" / "lukleh" / "besedy" / config_name) in result.stderr

    wrapper_result = subprocess.run(
        ["bash", str(COMPOSE_WRAPPER), mode, "ps"],
        cwd=REPO_ROOT,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )

    assert wrapper_result.returncode == 1
    assert wrapper_result.stderr == result.stderr


@pytest.mark.parametrize(
    (
        "mode",
        "override_var",
        "compose_overrides",
        "profiles",
        "extra_profile",
        "app_env",
        "instance",
    ),
    [
        (
            "development",
            "BESEDY_WEB_ENV_DEV",
            ["docker-compose.dev.yml"],
            ["mock-oauth"],
            "tools",
            "development",
            "development",
        ),
        (
            "production",
            "BESEDY_WEB_ENV_PROD",
            ["docker-compose.secure.yml", "docker-compose.production.yml"],
            ["backup"],
            None,
            "production",
            "production",
        ),
        (
            "test",
            "BESEDY_WEB_ENV_TEST",
            ["docker-compose.secure.yml"],
            ["mock-oauth", "mock-rag"],
            None,
            "test",
            "test",
        ),
    ],
)
def test_web_compose_wrapper_isolates_mode_and_forwards_resolved_env_file(
    tmp_path: Path,
    mode: str,
    override_var: str,
    compose_overrides: list[str],
    profiles: list[str],
    extra_profile: str | None,
    app_env: str,
    instance: str,
) -> None:
    env_file = tmp_path / f"{mode}.env"
    env_file.write_text(f"APP_ENV={app_env}\nCONFIG_FILE=/safe/config.toml\n", encoding="utf-8")

    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    docker = bin_dir / "docker"
    docker.write_text(
        """#!/usr/bin/env bash
set -euo pipefail
if [[ " $* " == *" config --format json "* ]]; then
  if [[ "$APP_ENV" == "production" ]]; then
    volume_source="besedy_production_postgres"
    external=true
  else
    volume_source="besedy_${BESEDY_COMPOSE_INSTANCE}_postgres"
    external=false
  fi
  volume_target="/var/lib/postgresql"
  printf '{"name":"%s","services":{"db":{"container_name":"%s-db","image":"postgres:18-bookworm","networks":{"default":null},"volumes":[{"type":"volume","source":"postgres_data","target":"%s"}]},"web":{"container_name":"%s-web","environment":{"APP_ENV":"%s"},"networks":{"besedy_internal":null,"default":null}}},"volumes":{"postgres_data":{"name":"%s","external":%s}},"networks":{"default":{"name":"%s_default","driver_opts":{"com.docker.network.bridge.name":"%s"},"enable_ipv6":false},"besedy_internal":{"name":"%s","external":true}}}\n' \
    "$COMPOSE_PROJECT_NAME" "$COMPOSE_PROJECT_NAME" "$volume_target" \
    "$COMPOSE_PROJECT_NAME" "$APP_ENV" "$volume_source" "$external" \
    "$COMPOSE_PROJECT_NAME" "$BESEDY_WEB_BRIDGE_NAME" "$BESEDY_INTERNAL_NETWORK"
  exit 0
fi
printf 'APP_ENV=%s\n' "$APP_ENV"
printf 'BESEDY_COMPOSE_INSTANCE=%s\n' "$BESEDY_COMPOSE_INSTANCE"
printf 'COMPOSE_PROJECT_NAME=%s\n' "$COMPOSE_PROJECT_NAME"
printf 'CONFIG_FILE=%s\n' "${CONFIG_FILE-unset}"
printf '%s\n' "$@"
""",
        encoding="utf-8",
    )
    docker.chmod(0o755)

    env = os.environ.copy()
    env[override_var] = str(env_file)
    env["PATH"] = f"{bin_dir}{os.pathsep}{env['PATH']}"
    env["APP_ENV"] = "production"
    env["COMPOSE_PROJECT_NAME"] = "besedy-production"
    env["CONFIG_FILE"] = "/production/config.toml"

    command = ["bash", str(COMPOSE_WRAPPER), mode]
    if extra_profile:
        command.extend(["--profile", extra_profile])
    command.extend(["ps", "--format", "json"])
    result = subprocess.run(
        command,
        cwd=REPO_ROOT,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )

    assert result.returncode == 0, result.stderr
    expected_args = [
        f"APP_ENV={app_env}",
        f"BESEDY_COMPOSE_INSTANCE={instance}",
        f"COMPOSE_PROJECT_NAME=besedy-{instance}",
        "CONFIG_FILE=unset",
        "compose",
        "-f",
        "docker-compose.yml",
    ]
    for compose_override in compose_overrides:
        expected_args.extend(["-f", compose_override])
    for profile in [*profiles, *([extra_profile] if extra_profile else [])]:
        expected_args.extend(["--profile", profile])
    expected_args.extend(
        [
            "--env-file",
            str(env_file),
            "ps",
            "--format",
            "json",
        ]
    )
    assert result.stdout.splitlines() == expected_args


def test_web_compose_wrapper_rejects_production_named_test_instance(tmp_path: Path) -> None:
    env_file = tmp_path / "test.env"
    env_file.write_text("APP_ENV=test\nCONFIG_FILE=/safe/config.toml\n", encoding="utf-8")
    env = os.environ.copy()
    env["BESEDY_WEB_ENV_TEST"] = str(env_file)
    env["BESEDY_WEB_COMPOSE_INSTANCE"] = "production"

    result = subprocess.run(
        ["bash", str(COMPOSE_WRAPPER), "test", "ps"],
        cwd=REPO_ROOT,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )

    assert result.returncode == 1
    assert "Unsafe test Compose instance 'production'" in result.stderr


def test_web_compose_wrapper_rejects_wrong_mode_env_file(tmp_path: Path) -> None:
    env_file = tmp_path / "test.env"
    env_file.write_text("APP_ENV=production\nCONFIG_FILE=/safe/config.toml\n", encoding="utf-8")
    env = os.environ.copy()
    env["BESEDY_WEB_ENV_TEST"] = str(env_file)

    result = subprocess.run(
        ["bash", str(COMPOSE_WRAPPER), "test", "ps"],
        cwd=REPO_ROOT,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )

    assert result.returncode == 1
    assert "APP_ENV is 'production', expected 'test'" in result.stderr


@pytest.mark.parametrize(
    "unsafe_args",
    [
        ["--project-name", "besedy-production", "config"],
        ["-pbesedy-production", "config"],
        ["--file=docker-compose.production.yml", "config"],
        ["-fdocker-compose.production.yml", "config"],
        ["--env-file", "/tmp/production.env", "config"],
        ["--project-directory=/tmp/production", "config"],
    ],
)
def test_web_compose_wrapper_rejects_resource_shaping_global_options(
    unsafe_args: list[str],
) -> None:
    result = subprocess.run(
        ["bash", str(COMPOSE_WRAPPER), "test", *unsafe_args],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        check=False,
    )

    assert result.returncode == 1
    assert "Unsafe Docker Compose option" in result.stderr


def compose_config(
    mode: str,
    *,
    internal_network: str | None = None,
    db_networks: dict[str, None] | None = None,
    config_file: str = "/safe/config.toml",
    jobs_api_base_url: str | None = None,
    rag_colbert_url: str | None = None,
) -> dict[str, object]:
    instance = mode
    volume_name = (
        "besedy_production_postgres"
        if mode == "production"
        else f"besedy_{instance}_postgres"
    )
    web_environment: dict[str, str] = {"APP_ENV": mode, "CONFIG_FILE": config_file}
    if jobs_api_base_url is not None:
        web_environment["JOBS_API_BASE_URL"] = jobs_api_base_url
    if rag_colbert_url is not None:
        web_environment["RAG_COLBERT_URL"] = rag_colbert_url
    return {
        "name": f"besedy-{instance}",
        "services": {
            "db": {
                "container_name": f"besedy-{instance}-db",
                "image": "postgres:18-bookworm",
                "networks": db_networks or {"default": None},
                "volumes": [
                    {
                        "type": "volume",
                        "source": "postgres_data",
                        "target": "/var/lib/postgresql",
                    }
                ],
            },
            "web": {
                "container_name": f"besedy-{instance}-web",
                "environment": web_environment,
                "networks": {"besedy_internal": None, "default": None},
            },
        },
        "volumes": {
            "postgres_data": {
                "name": volume_name,
                "external": mode == "production",
            }
        },
        "networks": {
            "default": {
                "name": f"besedy-{instance}_default",
                "driver_opts": {"com.docker.network.bridge.name": "br-bsdy-wtest"},
                "enable_ipv6": False,
            },
            "besedy_internal": {"name": internal_network or ("besedy-prod-internal" if mode == "production" else "besedy-internal"), "external": True},
        },
    }


def _default_network(config: dict[str, object]) -> dict[str, object]:
    networks = config["networks"]
    assert isinstance(networks, dict)
    return networks["default"]


def _without_bridge_name(config: dict[str, object]) -> dict[str, object]:
    del _default_network(config)["driver_opts"]
    return config


def _with_ipv6(config: dict[str, object]) -> dict[str, object]:
    _default_network(config)["enable_ipv6"] = True
    return config


def validate_compose_config(
    config: dict[str, object], mode: str, *extra_args: str
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["bash", str(COMPOSE_VALIDATOR), mode, mode, "besedy-prod-internal" if mode == "production" else "besedy-internal", *extra_args],
        cwd=REPO_ROOT,
        input=json.dumps(config),
        capture_output=True,
        text=True,
        check=False,
    )


def test_compose_validator_allows_production_text_in_non_resource_paths() -> None:
    config = compose_config(
        "test", config_file="/tmp/besedy-production-fixtures/config.toml"
    )

    result = validate_compose_config(config, "test")

    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize("image", ["postgres:18", "postgres:18-trixie"])
def test_compose_validator_rejects_a_different_database_distribution(image: str) -> None:
    config = compose_config("production")
    services = config["services"]
    assert isinstance(services, dict)
    database = services["db"]
    assert isinstance(database, dict)
    database["image"] = image

    result = validate_compose_config(config, "production")

    assert result.returncode == 1
    assert "expected 'postgres:18-bookworm'" in result.stderr


@pytest.mark.parametrize(
    ("mode", "config", "message"),
    [
        (
            "production",
            compose_config("production", internal_network="besedy-test_default"),
            "internal network is 'besedy-test_default'",
        ),
        (
            "test",
            compose_config(
                "test", db_networks={"besedy_internal": None, "default": None}
            ),
            "database must only join the project default network",
        ),
        (
            "test",
            _without_bridge_name(compose_config("test")),
            "default network bridge name is '', expected a br-bsdy* name",
        ),
        (
            "test",
            _with_ipv6(compose_config("test")),
            "default network must set enable_ipv6: false",
        ),
    ],
)
def test_compose_validator_rejects_cross_environment_networks(
    mode: str, config: dict[str, object], message: str
) -> None:
    result = validate_compose_config(config, mode)

    assert result.returncode == 1
    assert message in result.stderr


def _fake_docker_with_binds(bin_dir: Path, config: dict[str, object]) -> None:
    bin_dir.mkdir()
    config_file = bin_dir / "rendered.json"
    config_file.write_text(json.dumps(config), encoding="utf-8")
    docker = bin_dir / "docker"
    docker.write_text(
        f"""#!/usr/bin/env bash
set -euo pipefail
if [[ " $* " == *" config --format json "* ]]; then
  cat {config_file}
  exit 0
fi
printf 'BESEDY_HOST_UID=%s\\n' "${{BESEDY_HOST_UID-unset}}"
printf 'BESEDY_HOST_GID=%s\\n' "${{BESEDY_HOST_GID-unset}}"
""",
        encoding="utf-8",
    )
    docker.chmod(0o755)


def _bind_config(mode: str, root: Path) -> dict[str, object]:
    instance = {"development": "development", "test": "test", "production": "production"}[mode]
    project = f"besedy-{instance}"
    volume_name = (
        "besedy_production_postgres" if mode == "production" else f"besedy_{instance}_postgres"
    )
    return {
        "name": project,
        "services": {
            "db": {
                "container_name": f"{project}-db",
                "image": "postgres:18-bookworm",
                "networks": {"default": None},
                "volumes": [
                    {"type": "volume", "source": "postgres_data", "target": "/var/lib/postgresql"}
                ],
            },
            "web": {
                "container_name": f"{project}-web",
                "environment": {"APP_ENV": mode},
                "networks": {"besedy_internal": None, "default": None},
                "volumes": [
                    {"type": "bind", "source": str(root / "checkout"), "target": "/app"},
                    {"type": "volume", "target": "/app/node_modules"},
                    {
                        "type": "bind",
                        "source": str(root / "checkout/missing-file.toml"),
                        "target": "/app/missing-file.toml",
                    },
                    {"type": "bind", "source": str(root / "cache/.next"), "target": "/app/.cache-next"},
                    {"type": "bind", "source": str(root / "state/logs"), "target": "/var/log/besedy"},
                    {"type": "bind", "source": str(root / "fixtures"), "target": "/data/text"},
                    {"type": "bind", "source": str(root / "uploads"), "target": "/data/uploads"},
                    {"type": "bind", "source": str(root / "corrections"), "target": "/data/corrections"},
                    {
                        "type": "bind",
                        "source": str(root / "missing.toml"),
                        "target": "/data/config/besedy.docker.toml",
                    },
                ],
            },
        },
        "volumes": {"postgres_data": {"name": volume_name, "external": mode == "production"}},
        "networks": {
            "default": {
                "name": f"{project}_default",
                "driver_opts": {"com.docker.network.bridge.name": "br-bsdy-wtest"},
                "enable_ipv6": False,
            },
            "besedy_internal": {"name": "besedy-prod-internal" if mode == "production" else "besedy-internal", "external": True},
        },
    }


@pytest.mark.parametrize(
    ("mode", "override_var"),
    [("development", "BESEDY_WEB_ENV_DEV"), ("test", "BESEDY_WEB_ENV_TEST")],
)
def test_web_compose_wrapper_creates_missing_directory_mounts_as_the_invoking_user(
    tmp_path: Path, mode: str, override_var: str
) -> None:
    root = tmp_path / "host"
    (root / "checkout").mkdir(parents=True)
    env_file = tmp_path / f"{mode}.env"
    env_file.write_text(f"APP_ENV={mode}\n", encoding="utf-8")
    bin_dir = tmp_path / "bin"
    _fake_docker_with_binds(bin_dir, _bind_config(mode, root))

    env = os.environ.copy()
    env[override_var] = str(env_file)
    env["PATH"] = f"{bin_dir}{os.pathsep}{env['PATH']}"
    result = subprocess.run(
        ["bash", str(COMPOSE_WRAPPER), mode, "up", "-d"],
        cwd=REPO_ROOT,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )

    assert result.returncode == 0, result.stderr
    created = [
        root / "cache/.next",
        root / "state/logs",
        root / "fixtures",
        root / "uploads",
        root / "corrections",
        root / "checkout/node_modules",
        root / "checkout/.cache-next",
    ]
    for path in created:
        assert path.is_dir(), path
        assert path.stat().st_uid == os.getuid(), path
    assert not (root / "missing.toml").exists()
    assert not (root / "checkout/missing-file.toml").exists()
    assert f"BESEDY_HOST_UID={os.getuid()}" in result.stdout
    assert f"BESEDY_HOST_GID={os.getgid()}" in result.stdout


# Production mode validates the config mount with `realpath -e` (prod host only).
@requires_linux_host_tools("realpath -e")
def test_web_compose_wrapper_leaves_production_directory_mounts_to_the_operator(
    tmp_path: Path,
) -> None:
    root = tmp_path / "host"
    (root / "checkout").mkdir(parents=True)
    config = tmp_path / "besedy.container.toml"
    config.write_text("[paths]\n", encoding="utf-8")
    config.chmod(0o644)
    env_file = tmp_path / "production.env"
    env_file.write_text(
        "APP_ENV=production\n"
        f"CONFIG_FILE={config}\n"
        "CONFIG_MOUNT=/data/config/besedy.toml\n"
        "BESEDY_CONFIG=/data/config/besedy.toml\n",
        encoding="utf-8",
    )
    bin_dir = tmp_path / "bin"
    _fake_docker_with_binds(bin_dir, _bind_config("production", root))

    env = os.environ.copy()
    env["BESEDY_WEB_ENV_PROD"] = str(env_file)
    env["PATH"] = f"{bin_dir}{os.pathsep}{env['PATH']}"
    result = subprocess.run(
        ["bash", str(COMPOSE_WRAPPER), "production", "up", "-d"],
        cwd=REPO_ROOT,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )

    assert result.returncode == 0, result.stderr
    assert not (root / "state/logs").exists()
    assert not (root / "checkout/node_modules").exists()


@pytest.mark.skipif(os.geteuid() == 0, reason="root ignores directory permissions")
def test_web_compose_wrapper_warns_instead_of_failing_when_a_mount_cannot_be_created(
    tmp_path: Path,
) -> None:
    root = tmp_path / "host"
    (root / "checkout").mkdir(parents=True)
    locked = tmp_path / "locked"
    locked.mkdir()
    config = _bind_config("development", root)
    config["services"]["web"]["volumes"].append(  # type: ignore[index]
        {"type": "bind", "source": str(locked / "nas/original"), "target": "/data/original"}
    )
    env_file = tmp_path / "development.env"
    env_file.write_text("APP_ENV=development\n", encoding="utf-8")
    bin_dir = tmp_path / "bin"
    _fake_docker_with_binds(bin_dir, config)

    env = os.environ.copy()
    env["BESEDY_WEB_ENV_DEV"] = str(env_file)
    env["PATH"] = f"{bin_dir}{os.pathsep}{env['PATH']}"
    locked.chmod(0o555)
    try:
        result = subprocess.run(
            ["bash", str(COMPOSE_WRAPPER), "development", "up", "-d"],
            cwd=REPO_ROOT,
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
    finally:
        locked.chmod(0o755)

    assert result.returncode == 0, result.stderr
    assert f"Warning: could not create {locked / 'nas/original'}" in result.stderr
    assert (root / "state/logs").is_dir()


@pytest.mark.parametrize(
    ("mode", "override_var", "jobs_api_host"),
    [
        ("development", "BESEDY_WEB_ENV_DEV", "besedy-dev-jobs-api"),
        ("test", "BESEDY_WEB_ENV_TEST", "besedy-test-jobs-api"),
        ("production", "BESEDY_WEB_ENV_PROD", "besedy-prod-jobs-api"),
    ],
)
def test_web_compose_wrapper_points_web_at_its_own_jobs_runtime(
    tmp_path: Path, mode: str, override_var: str, jobs_api_host: str
) -> None:
    env_file = tmp_path / f"{mode}.env"
    env_file.write_text(f"APP_ENV={mode}\nCONFIG_FILE=/safe/config.toml\n", encoding="utf-8")
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    config_file = bin_dir / "rendered.json"
    config_file.write_text(json.dumps(compose_config(mode)), encoding="utf-8")
    docker = bin_dir / "docker"
    docker.write_text(
        f"""#!/usr/bin/env bash
set -euo pipefail
if [[ " $* " == *" config --format json "* ]]; then
  cat {config_file}
  exit 0
fi
printf 'BESEDY_JOBS_API_HOST=%s\\n' "${{BESEDY_JOBS_API_HOST-unset}}"
""",
        encoding="utf-8",
    )
    docker.chmod(0o755)

    env = os.environ.copy()
    env[override_var] = str(env_file)
    env["PATH"] = f"{bin_dir}{os.pathsep}{env['PATH']}"
    # An inherited value must not leak into the clean Compose environment.
    env["BESEDY_JOBS_API_HOST"] = "besedy-prod-jobs-api"
    result = subprocess.run(
        ["bash", str(COMPOSE_WRAPPER), mode, "ps"],
        cwd=REPO_ROOT,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )

    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == f"BESEDY_JOBS_API_HOST={jobs_api_host}"


def test_compose_validator_allows_a_host_alias_for_commands_that_change_nothing() -> None:
    # ps, logs, exec, and down (and the cron monitors that use them) keep working
    # while an env file still names host.docker.internal; up and run refuse it.
    config = compose_config("development", jobs_api_base_url="http://host.docker.internal:8390")

    assert validate_compose_config(config, "development", "false").returncode == 0
    assert validate_compose_config(config, "development", "true").returncode == 1


@pytest.mark.parametrize(
    ("mode", "jobs_api_base_url", "message"),
    [
        (
            "production",
            "http://jobs-api:8390",
            "a Compose service alias on besedy-prod-internal; unset it in the env file to use "
            "http://besedy-prod-jobs-api:8390",
        ),
        (
            "development",
            "http://jobs-api:8390/",
            "unset it in the env file to use http://besedy-dev-jobs-api:8390",
        ),
        (
            "test",
            "http://besedy-jobs-api:8390",
            "names the development jobs runtime; use http://besedy-test-jobs-api:8390",
        ),
        (
            "development",
            "http://besedy-prod-jobs-api:8390",
            "names another environment's jobs runtime; use http://besedy-dev-jobs-api:8390",
        ),
        (
            "production",
            "http://besedy-test-jobs-api:8390/",
            "names another environment's jobs runtime; use http://besedy-prod-jobs-api:8390",
        ),
        (
            "development",
            "http://host.docker.internal:8390",
            "web environment still points at host.docker.internal (JOBS_API_BASE_URL)",
        ),
    ],
)
def test_compose_validator_rejects_jobs_api_names_of_other_runtimes(
    mode: str, jobs_api_base_url: str, message: str
) -> None:
    result = validate_compose_config(
        compose_config(mode, jobs_api_base_url=jobs_api_base_url), mode
    )

    assert result.returncode == 1
    assert message in result.stderr


@pytest.mark.parametrize(
    ("mode", "jobs_api_base_url"),
    [
        ("production", "http://besedy-prod-jobs-api:8390"),
        ("test", "http://besedy-test-jobs-api:8390"),
        ("development", "http://besedy-jobs-api:8390"),
        ("development", "http://jobs.example.test:8390"),
        ("production", "https://jobs.example.internal/"),
        ("test", None),
    ],
)
def test_compose_validator_accepts_a_jobs_api_that_names_its_own_runtime(
    mode: str, jobs_api_base_url: str | None
) -> None:
    result = validate_compose_config(
        compose_config(mode, jobs_api_base_url=jobs_api_base_url), mode
    )

    assert result.returncode == 0, result.stderr


def test_compose_validator_keeps_the_test_stack_off_the_shared_search_service() -> None:
    shared_url = "http://besedy-colbert:8192/query"

    rejected = validate_compose_config(
        compose_config("test", rag_colbert_url=shared_url), "test"
    )

    assert rejected.returncode == 1
    assert "names the shared ColBERT service" in rejected.stderr
    for mode, url in (
        ("test", "http://rag-mock:18192/query"),
        ("development", shared_url),
        ("production", shared_url),
    ):
        accepted = validate_compose_config(compose_config(mode, rag_colbert_url=url), mode)
        assert accepted.returncode == 0, accepted.stderr


def test_resolver_prints_the_mode_template_with_the_template_option() -> None:
    for mode, example_name in (
        ("development", ".env.dev.example"),
        ("production", ".env.prod.example"),
        ("test", ".env.test.example"),
    ):
        result = subprocess.run(
            ["bash", str(RESOLVER), mode, "--template"],
            capture_output=True,
            text=True,
            check=True,
        )
        assert result.stdout == f"{REPO_ROOT / 'web' / example_name}\n"


def test_scripts_the_compose_wrapper_runs_directly_are_executable_in_git() -> None:
    # core.fileMode=false hides a missing executable bit locally, and every
    # wrapper call then fails with "Permission denied" on a fresh checkout.
    in_git = subprocess.run(
        ["git", "rev-parse", "--is-inside-work-tree"],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    if in_git.returncode != 0:
        pytest.skip("not a git checkout")
    wrapper = COMPOSE_WRAPPER.read_text(encoding="utf-8")
    scripts = sorted(set(re.findall(r'"\$script_dir/([A-Za-z0-9_.-]+\.sh)"', wrapper)))
    assert "check_web_env_keys.sh" in scripts

    listed = subprocess.run(
        ["git", "ls-files", "-s", "--", *(f"scripts/{name}" for name in scripts)],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.splitlines()
    modes = {line.split("\t")[1]: line.split()[0] for line in listed}

    assert modes == {f"scripts/{name}": "100755" for name in scripts}


SENTINEL = "SENTINEL-VALUE-5f3a"


def _fake_compose(bin_dir: Path, rendered: dict[str, object] | None) -> Path:
    """Fake docker that logs every call.

    `config --format json` prints `rendered` and `config --quiet` succeeds, or
    both fail the way Compose does on a missing required variable when
    `rendered` is None. Any other command succeeds silently.
    """
    bin_dir.mkdir()
    calls = bin_dir / "calls.log"
    rendered_file = bin_dir / "rendered.json"
    if rendered is not None:
        rendered_file.write_text(json.dumps(rendered), encoding="utf-8")
    docker = bin_dir / "docker"
    docker.write_text(
        f"""#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> {calls}
if [[ " $* " == *" config --format json "* || " $* " == *" config --quiet "* ]]; then
  if [[ -f {rendered_file} ]]; then
    [[ " $* " == *" --quiet "* ]] || cat {rendered_file}
    exit 0
  fi
  echo "required variable CONFIG_FILE is missing a value: CONFIG_FILE is required" >&2
  exit 15
fi
""",
        encoding="utf-8",
    )
    docker.chmod(0o755)
    return calls


def _run_wrapper(
    tmp_path: Path, mode: str, override_var: str, env_file: Path, *command: str
) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env[override_var] = str(env_file)
    env["PATH"] = f"{tmp_path / 'bin'}{os.pathsep}{env['PATH']}"
    return subprocess.run(
        ["bash", str(COMPOSE_WRAPPER), mode, *command],
        cwd=REPO_ROOT,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )


def _compose_subcommands(calls: Path) -> list[str]:
    return [
        line.split(" --env-file ", 1)[-1].split(" ", 1)[-1]
        for line in calls.read_text(encoding="utf-8").splitlines()
    ]


def test_web_compose_wrapper_keeps_composes_error_and_points_at_the_template(
    tmp_path: Path,
) -> None:
    env_file = tmp_path / "production.env"
    env_file.write_text(f"APP_ENV=production\nAUTH_SECRET={SENTINEL}\n", encoding="utf-8")
    calls = _fake_compose(tmp_path / "bin", None)

    result = _run_wrapper(tmp_path, "production", "BESEDY_WEB_ENV_PROD", env_file, "ps")

    # Compose's error and exit status stand; the wrapper only adds where to look.
    assert result.returncode == 15
    assert "required variable CONFIG_FILE is missing a value" in result.stderr
    assert "`just env-check prod` lists the differences" in result.stderr
    assert f"env file: {env_file}\n" in result.stderr
    assert f"template: {REPO_ROOT / 'web' / '.env.prod.example'}\n" in result.stderr
    assert SENTINEL not in result.stdout + result.stderr
    assert _compose_subcommands(calls) == ["config --format json"]


@pytest.mark.parametrize(
    ("command", "warns"),
    [(["up", "-d"], True), (["scale", "web=2"], True), (["ps"], False)],
)
def test_web_compose_wrapper_warns_about_unused_keys_only_when_changing_resources(
    tmp_path: Path, command: list[str], warns: bool
) -> None:
    root = tmp_path / "host"
    (root / "checkout").mkdir(parents=True)
    env_file = tmp_path / "test.env"
    env_file.write_text(
        "APP_ENV=test\n"
        # Renamed to ARTWORK_DIR.
        f"POSTERS_DIR={SENTINEL}\n"
        # Commented out in web/.env.test.example.
        "VAPID_PUBLIC_KEY=public\n"
        # Used by the Compose files but not in the template.
        "WEB_LOGS_DIR=/logs\n"
        # Used only by another key of the same file.
        "SOURCE=ready\n"
        "AUTH_SECRET=${SOURCE}\n",
        encoding="utf-8",
    )
    calls = _fake_compose(tmp_path / "bin", _bind_config("test", root))

    result = _run_wrapper(tmp_path, "test", "BESEDY_WEB_ENV_TEST", env_file, *command)

    assert result.returncode == 0, result.stderr
    if warns:
        assert "(renamed or removed?): POSTERS_DIR\n" in result.stderr
        assert str(REPO_ROOT / "web" / ".env.test.example") in result.stderr
    else:
        assert "renamed or removed?" not in result.stderr
    assert SENTINEL not in result.stdout + result.stderr
    # The comparison reads files only; it never adds a Compose call.
    assert _compose_subcommands(calls)[0] == "config --format json"
    assert not any(" config " in f" {sub} " for sub in _compose_subcommands(calls)[1:])


def test_env_check_lists_absent_template_keys_without_failing(tmp_path: Path) -> None:
    env_file = tmp_path / "production.env"
    env_file.write_text(f"APP_ENV=production\nAUTH_SECRET={SENTINEL}\n", encoding="utf-8")
    calls = _fake_compose(tmp_path / "bin", {})

    result = _run_wrapper(tmp_path, "production", "BESEDY_WEB_ENV_PROD", env_file, "env-check")

    # Compose accepts the file, so absent optional keys are only listed.
    assert result.returncode == 0, result.stderr
    assert "Compose: accepts this env file\n" in result.stdout
    absent_line = next(
        line
        for line in result.stdout.splitlines()
        if line.startswith("Template keys the env file does not set (many are optional): ")
    )
    assert "CONFIG_FILE" in absent_line.split(": ", 1)[1].split()
    assert "Env file keys that neither the template" in result.stdout
    assert SENTINEL not in result.stdout + result.stderr
    assert _compose_subcommands(calls) == ["config --quiet"]


def test_env_check_exit_status_is_composes_verdict(tmp_path: Path) -> None:
    env_file = tmp_path / "test.env"
    env_file.write_text(f"APP_ENV=test\nPOSTERS_DIR={SENTINEL}\n", encoding="utf-8")
    _fake_compose(tmp_path / "bin", None)

    result = _run_wrapper(tmp_path, "test", "BESEDY_WEB_ENV_TEST", env_file, "env-check")

    assert result.returncode == 1
    assert "required variable CONFIG_FILE is missing a value" in result.stderr
    assert "Compose: rejects this env file" in result.stdout
    assert (
        "Env file keys that neither the template, the Compose files, nor another key uses: "
        "POSTERS_DIR\n"
    ) in result.stdout
    assert SENTINEL not in result.stdout + result.stderr


@pytest.mark.skipif(shutil.which("just") is None, reason="requires just")
@pytest.mark.parametrize(
    ("alias", "mode", "override_var", "template"),
    [
        ("dev", "development", "BESEDY_WEB_ENV_DEV", ".env.dev.example"),
        ("prod", "production", "BESEDY_WEB_ENV_PROD", ".env.prod.example"),
        ("test", "test", "BESEDY_WEB_ENV_TEST", ".env.test.example"),
        ("development", "development", "BESEDY_WEB_ENV_DEV", ".env.dev.example"),
    ],
)
def test_env_check_recipe_accepts_short_and_long_mode_names(
    tmp_path: Path, alias: str, mode: str, override_var: str, template: str
) -> None:
    env_file = tmp_path / f"{mode}.env"
    env_file.write_text(f"APP_ENV={mode}\n", encoding="utf-8")
    calls = _fake_compose(tmp_path / "bin", {})

    env = os.environ.copy()
    env[override_var] = str(env_file)
    env["PATH"] = f"{tmp_path / 'bin'}{os.pathsep}{env['PATH']}"
    # The Justfile runs recipes in a login shell, whose profile may reset PATH
    # and hide the fake docker; a plain shell keeps it first.
    result = subprocess.run(
        ["just", "--shell", "bash", "--shell-arg", "-c", "env-check", alias],
        cwd=REPO_ROOT,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )

    assert result.returncode == 0, result.stderr
    assert f"Template: {REPO_ROOT / 'web' / template}\n" in result.stdout
    assert calls.exists()


def _compose_available() -> bool:
    if shutil.which("docker") is None:
        return False
    return (
        subprocess.run(["docker", "compose", "version"], capture_output=True, check=False).returncode
        == 0
    )


@pytest.mark.skipif(not _compose_available(), reason="requires docker compose")
def test_env_check_on_the_test_template_with_real_compose(tmp_path: Path) -> None:
    template = (REPO_ROOT / "web" / ".env.test.example").read_text(encoding="utf-8")
    env_file = tmp_path / "test.env"
    env_file.write_text(template + f"POSTERS_DIR={SENTINEL}\n", encoding="utf-8")

    env = os.environ.copy()
    env["BESEDY_WEB_ENV_TEST"] = str(env_file)
    result = subprocess.run(
        ["bash", str(COMPOSE_WRAPPER), "test", "env-check"],
        cwd=REPO_ROOT,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )

    assert result.returncode == 0, result.stdout + result.stderr
    assert "Template keys the env file does not set (many are optional): none\n" in result.stdout
    assert (
        "Env file keys that neither the template, the Compose files, nor another key uses: "
        "POSTERS_DIR\n"
    ) in result.stdout
    assert SENTINEL not in result.stdout + result.stderr
