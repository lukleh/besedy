"""Locally built Compose images must never be pulled from a registry."""

from __future__ import annotations

import subprocess
from pathlib import Path

import pytest
import yaml

REPO_ROOT = Path(__file__).resolve().parents[1]
# Tracked files only: a filesystem glob also finds copies under ignored
# directories such as node_modules or a worktree checked out inside the repo.
COMPOSE_FILES = sorted(
    REPO_ROOT / line
    for line in subprocess.run(
        ["git", "ls-files", "-z", "--", "docker-compose*.yml", "**/docker-compose*.yml"],
        cwd=REPO_ROOT,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.split("\0")
    if line
)


class _ComposeLoader(yaml.SafeLoader):
    """SafeLoader that also reads Compose's overlay merge tags."""


def _construct_untagged(loader: yaml.SafeLoader, node: yaml.Node) -> object:
    if isinstance(node, yaml.MappingNode):
        return loader.construct_mapping(node, deep=True)
    if isinstance(node, yaml.SequenceNode):
        return loader.construct_sequence(node, deep=True)
    assert isinstance(node, yaml.ScalarNode)
    return loader.construct_scalar(node)


# `!reset` and `!override` change how an overlay merges into its base file; the
# value they tag is ordinary YAML.
for _tag in ("!reset", "!override"):
    _ComposeLoader.add_constructor(_tag, _construct_untagged)


def _built_named_services(path: Path) -> list[tuple[str, dict]]:
    document = yaml.load(path.read_text(encoding="utf-8"), Loader=_ComposeLoader)
    services = (document or {}).get("services") or {}
    return [
        (name, service)
        for name, service in services.items()
        if isinstance(service, dict) and "build" in service and "image" in service
    ]


def test_compose_files_found() -> None:
    assert any(_built_named_services(path) for path in COMPOSE_FILES)


@pytest.mark.parametrize("path", COMPOSE_FILES, ids=lambda p: str(p.relative_to(REPO_ROOT)))
def test_built_images_are_never_pulled(path: Path) -> None:
    # With Compose's default pull policy a missing image is first pulled under
    # its tag (e.g. docker.io/besedy/nemo:local) and only built when that fails.
    missing = [
        name
        for name, service in _built_named_services(path)
        if service.get("pull_policy") != "never"
    ]
    assert missing == [], f"{path.relative_to(REPO_ROOT)}: set pull_policy: never on {missing}"
