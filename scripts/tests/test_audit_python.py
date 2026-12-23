"""Exercise the Python audit policy without querying PyPI."""

import json
import subprocess
from unittest.mock import patch

import pytest

from scripts import audit_python


def package(name="pillow", version="13.0.0", advisory="CVE-2026-137940", fixes=()):
    return {"name": name, "version": version, "vulns": [{"id": advisory, "fix_versions": list(fixes)}]}


def run_audit(*dependencies, status=1):
    report = json.dumps({"dependencies": dependencies})
    with patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], status, report)):
        return audit_python.main()


def test_unfixed_pillow_advisory_is_visible(capsys):
    checkout = {"name": "echo-agent", "skip_reason": "distribution marked as editable"}
    assert run_audit(checkout, package()) == 0
    output = capsys.readouterr().out
    assert "::warning::" in output and "CVE-2026-137940" in output


@pytest.mark.parametrize("dependencies", [
    [package(fixes=["13.0.1"])],
    [package(version="13.0.1")],
    [package(name="another-package")],
    [package(advisory="other")],
    [package(), package(name="another-package", advisory="other")],
    [package(), {"name": "other", "skip_reason": "not found"}],
])
def test_other_findings_block_ci(dependencies):
    assert run_audit(*dependencies) == 1


@pytest.mark.parametrize("directory, source", [
    ("echo_agent", "from PIL import ImageMath as math"),
    ("skills", "import PIL._imagingmath"),
])
def test_using_affected_api_blocks_ci(tmp_path, monkeypatch, directory, source):
    monkeypatch.setattr(audit_python, "RUNTIME", tmp_path)
    for folder in ("echo_agent", "skills"):
        (tmp_path / folder).mkdir()
    (tmp_path / directory / "example.py").write_text(source)
    assert run_audit(package()) == 1


def test_clean_audit_and_tool_errors():
    clean = {"name": "pillow", "version": "13.0.1", "vulns": []}
    assert run_audit(clean, status=0) == 0
    assert run_audit({"name": "echo-agent", "skip_reason": "distribution marked as editable"}, status=0) == 1
    assert run_audit(clean, status=1) == 1
    assert run_audit(package(), status=2) == 2
    with patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 1, "")):
        assert audit_python.main() == 1
