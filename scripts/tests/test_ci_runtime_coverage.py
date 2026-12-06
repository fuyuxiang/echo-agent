"""Keep a comparable Runtime coverage report in the CI test matrix."""

import shlex
from pathlib import Path

import yaml


def test_runtime_ci_uploads_coverage_from_one_python_version():
    workflow_path = Path(__file__).resolve().parents[2] / ".github" / "workflows" / "ci.yml"
    workflow = yaml.safe_load(workflow_path.read_text(encoding="utf-8"))
    job = workflow["jobs"]["test"]
    versions = job["strategy"]["matrix"]["python-version"]
    steps = job["steps"]
    test_steps = [step for step in steps if step.get("run", "").startswith("python -m pytest tests/")]
    coverage_steps = [step for step in test_steps if "--cov" in shlex.split(step["run"])]
    assert len(coverage_steps) == 1, "CI must generate one Runtime coverage report per run"
    coverage_step, = coverage_steps

    assert len(versions) > 1
    coverage_condition = "matrix.python-version == '3.11'"
    assert "3.11" in versions
    assert coverage_step["if"] == coverage_condition
    arguments = shlex.split(coverage_step["run"])
    assert "--cov-fail-under=0" in arguments
    assert not coverage_step.get("continue-on-error", False)
    plain_steps = [step for step in test_steps if step is not coverage_step]
    assert [step["if"] for step in plain_steps] == ["matrix.python-version != '3.11'"]

    report_name = "coverage.xml"
    assert f"--cov-report=xml:{report_name}" in arguments
    report_path = f"echo-agent-runtime/{report_name}"
    upload_step, = [
        step for step in steps
        if step.get("uses", "").startswith("actions/upload-artifact@")
        and step.get("with", {}).get("path") == report_path
    ]
    assert steps.index(upload_step) > steps.index(coverage_step)
    assert coverage_condition in upload_step["if"]
    assert f"hashFiles('{report_path}')" in upload_step["if"]
    assert upload_step["with"]["if-no-files-found"] == "error"
