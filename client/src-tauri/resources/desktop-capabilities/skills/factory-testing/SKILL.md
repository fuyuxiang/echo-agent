---
name: factory-testing
description: "Execute the software factory's numbered acceptance checks against a specific runnable candidate and save reproducible evidence."
metadata:
  echoagent-display-name: "软件测试验证"
---

# Factory testing

Read [the handoff contract](../factory-requirements/references/factory-handoff.md), resolved relative to this Skill’s SKILL.md directory, the requirements, and the candidate manifest. Compute the candidate fingerprint and confirm it matches the manifest before running tests.

1. Exercise every acceptance check through the product entry point with isolated test data. Use the project's runner or a small executable check when repeatability requires it. Cover behaviors using the expected outcome from the requirements, including relevant negative paths. Preserve product source while testing.
2. Save `delivery/test-results.json` with the tested fingerprint and all check outcomes. Record reproducible commands and what was observed. Record failing or blocked checks explicitly and send the affected IDs and evidence to the owning role. Run the checks again after a candidate change.
