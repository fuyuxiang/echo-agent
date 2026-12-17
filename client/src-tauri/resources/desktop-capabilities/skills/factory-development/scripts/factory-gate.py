#!/usr/bin/env python3
"""Check that a factory candidate has passing evidence for every required check."""

import argparse
import hashlib
import json
from pathlib import Path


def require_text(value, field):
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{field} must be nonempty text")
    return value


def require_items(value, field):
    if not isinstance(value, list) or not value:
        raise ValueError(f"{field} must be a nonempty array")
    return value


def fingerprint(run_directory, files, run_command):
    product = (run_directory / "product").resolve(strict=True)
    run_command = require_text(run_command, "candidate run_command")
    hashes = {}
    for filename in require_items(files, "candidate files"):
        name = require_text(filename, "candidate filename")
        relative = Path(name)
        if relative.is_absolute() or ".." in relative.parts or name != relative.as_posix():
            raise ValueError(f"expected a normalized product-relative filename: {name}")
        if name in hashes:
            raise ValueError(f"duplicate candidate file: {name}")
        path = (product / relative).resolve(strict=True)
        if product not in path.parents or not path.is_file():
            raise ValueError(f"expected a regular file within product: {name}")
        hashes[name] = hashlib.sha256(path.read_bytes()).hexdigest()
    requirements = run_directory / "delivery" / "requirements.json"
    inputs = {
        "files": hashes,
        "requirements": hashlib.sha256(requirements.read_bytes()).hexdigest(),
        "run_command": run_command,
    }
    encoded = json.dumps(inputs, sort_keys=True, separators=(",", ":")).encode()
    return "sha256:" + hashlib.sha256(encoded).hexdigest()


def read_record(delivery, name):
    record = json.loads((delivery / name).read_text(encoding="utf-8"))
    if not isinstance(record, dict):
        raise ValueError(f"{name} must contain a JSON object")
    return record


def indexed(items, field):
    entries = {}
    for item in require_items(items, field):
        if not isinstance(item, dict):
            raise ValueError(f"{field} entries must be objects")
        key = require_text(item.get("id"), f"{field} ID")
        if key in entries:
            raise ValueError(f"duplicate {field} ID: {key}")
        entries[key] = item
    return entries


def validate_gate(run_directory):
    delivery = run_directory / "delivery"
    requirements = read_record(delivery, "requirements.json")
    candidate = read_record(delivery, "candidate.json")
    evidence = read_record(delivery, "test-results.json")

    require_text(requirements.get("request"), "original request")
    current = fingerprint(run_directory, candidate.get("files"), candidate.get("run_command"))
    if current != candidate.get("fingerprint"):
        raise ValueError("product files, requirements, or run command no longer match the candidate fingerprint")
    if current != evidence.get("fingerprint"):
        raise ValueError("test results belong to a different candidate")

    required = set()
    for req in indexed(requirements.get("requirements"), "requirement").values():
        require_text(req.get("description"), "requirement description")
        for key, check in indexed(req.get("checks"), "required check").items():
            if key in required:
                raise ValueError(f"duplicate required check ID: {key}")
            require_text(check.get("expected"), f"{key} expected result")
            required.add(key)

    results = indexed(evidence.get("checks"), "evidence check")
    missing = sorted(required - results.keys())
    if missing:
        raise ValueError(f"missing evidence for {', '.join(missing)}")
    unsuccessful = sorted(key for key in required if results[key].get("status") != "PASS")
    if unsuccessful:
        raise ValueError(f"checks without passing results: {', '.join(unsuccessful)}")
    for key in sorted(required):
        require_text(results[key].get("command"), f"{key} verification command")
        require_text(results[key].get("observed"), f"{key} observed result")

    return current, len(required)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="operation", required=True)
    seal = commands.add_parser("fingerprint")
    seal.add_argument("--run-command", required=True)
    seal.add_argument("run_directory", type=Path)
    seal.add_argument("files", nargs="+")
    gate = commands.add_parser("gate")
    gate.add_argument("run_directory", type=Path)
    args = parser.parse_args()
    try:
        if args.operation == "fingerprint":
            print(fingerprint(args.run_directory, args.files, args.run_command))
        else:
            current, count = validate_gate(args.run_directory)
            print(f"PASS {current} ({count} required checks)")
    except (OSError, ValueError) as error:
        parser.exit(1, f"Gate stopped: {error}\n")


if __name__ == "__main__":
    main()
