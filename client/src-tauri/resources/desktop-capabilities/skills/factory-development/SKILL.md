---
name: factory-development
description: "Implement and run the software factory candidate from its requirements and architecture, or repair a verified defect before retesting."
metadata:
  echoagent-display-name: "软件开发实现"
---

# Factory implementation

Read [the handoff contract](../factory-requirements/references/factory-handoff.md), resolved relative to this Skill’s SKILL.md directory, the requirements, and the design. Read applicable failures on a retry.

Implement the scoped tasks in `product/`. Keep setup repeatable, provide the instructions the product needs, and use the documented entry point to run a smoke check with fresh data. Fix implementation and startup failures before handing off. Preserve the requirement IDs and expected outcomes.

List the complete build and runtime inputs in `delivery/candidate.json`. Compute its fingerprint with [the delivery gate helper](scripts/factory-gate.py) after all product changes. Record the command that runs the product from the run directory. If the candidate changes after testing, hand the new fingerprint back to testing.
