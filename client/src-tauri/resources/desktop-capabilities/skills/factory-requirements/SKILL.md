---
name: factory-requirements
description: "Turn a standalone software factory request into numbered requirements and observable acceptance checks. Lead the five-role workflow when asked to deliver a complete product."
metadata:
  echoagent-display-name: "软件需求梳理"
---

# Factory requirements

Read [the handoff contract](references/factory-handoff.md). Use the requested run directory or choose a new directory in the current workspace. Keep the product and the delivery records under that directory.

1. Preserve the user's original request in `delivery/requirements.json`. Convert each requested behavior into an identifiable requirement with observable acceptance checks. Cover persistence, validation, or permissions when the request depends on them. Record material assumptions. Use reasonable defaults for reversible details. Ask only when a missing choice materially changes the intended product or makes completion infeasible.
2. For requirements-only work, return the requirements artifact. For a request to deliver a product, use each sibling skill at its turn, loading its instructions when needed and using the saved inputs from the preceding stage. One EchoPilot session can perform all five roles. Continue through acceptance without waiting after each handoff.
3. When a stage fails, resume at the role that owns the cause. Recheck the downstream stages affected by its changes. End with the runnable product and passing acceptance report, or report the specific unresolved blocker when a retry would repeat the same failure.
