# Software factory handoff

The run directory contains `product/` and `delivery/`. Use relative paths in delivery records. The requirements skill is the entry for full delivery. The five local roles run in this order.

| Role entry | Reads | Writes |
|---|---|---|
| `factory-requirements` | User request | `delivery/requirements.json` |
| `factory-architecture` | Requirements | `delivery/design.md` |
| `factory-development` | Requirements, design, applicable failures | `product/`, `delivery/candidate.json` |
| `factory-testing` | Requirements, candidate, running product | Repeatable checks and `delivery/test-results.json` |
| `factory-acceptance` | Requirements, candidate, test results, running product | `delivery/acceptance.md` |

## Requirements

`requirements.json` contains the verbatim `request`, any `assumptions`, and a nonempty `requirements` array. Each requirement has a unique `id` such as `REQ-001`, a `description`, and a nonempty `checks` array. Each check has a globally unique `id` such as `AC-001` and an `expected` observable result. Keep the IDs stable through revisions. Requirements and design stay read-only for development, testing, and acceptance. Return scope conflicts to the requirements role.

## Candidate and test evidence

`candidate.json` contains the `fingerprint`, a nonempty array of `files` relative to `product/`, and a `run_command` that the user can run from the run directory. List every file required to build or run the product, including dependency manifests, runtime configuration, and assets. Keep test data and generated files outside the list. The fingerprint covers the requirements and the exact run command as well as the product files. Use the script inside the sibling `factory-development` skill.

```text
python3 <factory-development>/scripts/factory-gate.py fingerprint --run-command '<candidate run command>' <run-directory> <product-file> ...
```

`test-results.json` contains `fingerprint` for the candidate actually tested and a `checks` array with one row per acceptance check. Each row has `id`, `status` (`PASS`, `FAIL`, or `BLOCKED`), a repeatable `command`, and the actual `observed` result. Save or link supporting logs when they help explain a failure. Run the checks through the product's documented entry point with controlled test data. A changed candidate must be retested.

## Acceptance

Use the same bundled script to validate candidate identity and complete passing evidence.

```text
python3 <factory-development>/scripts/factory-gate.py gate <run-directory>
```

Acceptance independently exercises a core journey on the current candidate. The machine gate and the independent run must both pass before the acceptance role gives a PASS decision. FAIL means a demonstrated mismatch. BLOCKED means evidence, environment, or an unresolved prerequisite stopped the check. Route behavior failures to development, verification gaps to testing, and specification issues to their owning role. Save the report with the fingerprint, verdict, reproduced behavior, and any unresolved reason.
