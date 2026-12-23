"""Run pip-audit with a temporary, conditional exception for Pillow ImageMath."""

import json
from pathlib import Path
import subprocess
import sys


RUNTIME = Path(__file__).resolve().parents[1] / "echo-agent-runtime"


def uses_image_math(runtime: Path) -> bool:
    # Include bundled FastEmbed and skill scripts, including lazy imports.
    for directory in (runtime / "echo_agent", runtime / "skills"):
        if not directory.is_dir():
            raise FileNotFoundError(directory)
        for path in directory.rglob("*.py"):
            source = path.read_bytes().lower()
            if b"imagemath" in source or b"_imagingmath" in source:
                print(f"Review Pillow ImageMath usage in {path}")
                return True
    return False


def main() -> int:
    audit = subprocess.run(
        [sys.executable, "-m", "pip_audit", "--skip-editable", "--format", "json", "--desc", "off"],
        stdout=subprocess.PIPE, text=True,
    )
    if audit.returncode not in (0, 1) or not audit.stdout.strip():
        return audit.returncode or 1

    audited = 0
    findings = []
    for package in json.loads(audit.stdout)["dependencies"]:
        name = package["name"]
        if "skip_reason" in package:
            # Only the unpublished editable checkout is expected to be skipped.
            if name == "echo-agent" and package["skip_reason"] == "distribution marked as editable":
                continue
            print(f"Could not audit {name}: {package['skip_reason']}")
            return 1
        audited += 1
        for vuln in package["vulns"]:
            fixes = vuln["fix_versions"]
            print(f"{name} {package['version']} {vuln['id']}  Fix versions: {', '.join(fixes) or 'none'}")
            findings.append((name, package["version"], vuln["id"], fixes))

    if not audited:
        print("pip-audit reported no audited dependencies")
        return 1
    if not findings:
        return audit.returncode

    # https://github.com/advisories/GHSA-rr9w-vmjp-9cg9
    # Remove this exception and raise the Pillow floor when a fix ships.
    if (
        audit.returncode == 1
        and findings == [("pillow", "13.0.0", "CVE-2026-137940", [])]
        and not uses_image_math(RUNTIME)
    ):
        print(
            "::warning::Pillow 13.0.0 CVE-2026-137940 has no published fix. "
            "No direct ImageMath references found in the Runtime or bundled skills."
        )
        return 0
    return 1


if __name__ == "__main__":
    sys.exit(main())
