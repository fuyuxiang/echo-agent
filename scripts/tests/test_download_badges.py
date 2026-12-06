"""Exercise the workflow's download and badge rendering in a temporary checkout."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

import pytest
import yaml


ROOT = Path(__file__).resolve().parents[2]
BADGE_DIR = Path(".github/badges")
BADGES = {
    "runtime-downloads.svg": "Runtime downloads: 1,234",
    "desktop-downloads.svg": "Desktop downloads: 5,678",
    "stats-updated.svg": "Stats updated: 2026-12-05",
}
VALID_STATS = {
    "generatedAt": "2026-12-05",
    "echo_agent": {"total": 1234},
    "client": {"total": 5678},
}
pytestmark = pytest.mark.skipif(shutil.which("bash") is None, reason="requires bash")


@pytest.mark.parametrize(
    ("fetch_status", "response", "updates_badges"),
    [
        pytest.param(0, json.dumps(VALID_STATS), True, id="valid-download"),
        pytest.param(22, json.dumps(VALID_STATS), False, id="fetch-failure"),
        pytest.param(0, '{"generatedAt":', False, id="invalid-json"),
        pytest.param(
            0, json.dumps({**VALID_STATS, "client": {"total": True}}), False, id="invalid-total",
        ),
    ],
)
def test_download_badge_update(tmp_path, fetch_status, response, updates_badges):
    workflow = yaml.safe_load((ROOT / ".github/workflows/download-stats.yml").read_text(encoding="utf-8"))
    refresh = next(step["run"] for step in workflow["jobs"]["update"]["steps"] if "curl " in step.get("run", ""))

    checkout = tmp_path / "test checkout"
    badge_dir = checkout / BADGE_DIR
    badge_dir.mkdir(parents=True)
    before = {}
    for name in BADGES:
        source = ROOT / BADGE_DIR / name
        shutil.copy2(source, badge_dir / name)
        before[name] = source.read_bytes()
    (checkout / "scripts").mkdir()
    shutil.copy2(ROOT / "scripts/update_download_badges.py", checkout / "scripts")

    runner_temp = tmp_path / "runner temp"
    runner_temp.mkdir()
    body = tmp_path / "stats.json"
    body.write_text(response, encoding="utf-8")
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    curl_args = tmp_path / "curl-args"
    curl = bin_dir / "curl"
    curl.write_text(
        '#!/bin/sh\n'
        'set -e\n'
        'printf "%s\\n" "$@" > "$BADGE_TEST_ARGS"\n'
        'while [ "$#" -gt 0 ]; do\n'
        '  case "$1" in\n'
        '    -o|--output) cp "$BADGE_TEST_RESPONSE" "$2"; exit "$BADGE_TEST_STATUS" ;;\n'
        '  esac\n'
        '  shift\n'
        'done\n'
        'exit 64\n',
        encoding="utf-8",
    )
    curl.chmod(0o755)
    env = {
        **os.environ,
        "PATH": os.pathsep.join((str(bin_dir), str(Path(sys.executable).parent), os.defpath)),
        "RUNNER_TEMP": str(runner_temp),
        "BADGE_TEST_ARGS": str(curl_args),
        "BADGE_TEST_RESPONSE": str(body),
        "BADGE_TEST_STATUS": str(fetch_status),
    }
    result = subprocess.run(
        ["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", refresh],
        cwd=checkout, env=env, text=True, capture_output=True, timeout=10,
    )

    args = curl_args.read_text(encoding="utf-8").splitlines()
    assert "https://www.ojlab.com/data/stats.json" in args
    assert args[0] == "-q"
    for flag in ("--proto", "--proto-redir"):
        assert args[args.index(flag) + 1] == "=https"
    if updates_badges:
        assert result.returncode == 0, result.stderr
        for name, title in BADGES.items():
            assert f"<title>{title}</title>" in (badge_dir / name).read_text(encoding="utf-8")
    else:
        assert result.returncode != 0
        assert {name: (badge_dir / name).read_bytes() for name in BADGES} == before
