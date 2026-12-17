---
name: factory-acceptance
description: "Make the software factory's delivery decision by tracing all acceptance checks to runtime evidence and independently exercising the delivered candidate."
metadata:
  echoagent-display-name: "软件交付验收"
---

# Factory acceptance

Read [the handoff contract](../factory-requirements/references/factory-handoff.md), resolved relative to this Skill’s SKILL.md directory, compare the numbered requirements with the user's original request, and inspect the test evidence. Run the documented machine gate. Then use the delivered run command to independently exercise a core user journey on a clean instance or fresh data. Verify the actual outputs or state changes from the journey.

Write `delivery/acceptance.md` with the verdict, candidate fingerprint, one trace per required check, and the independent verification commands and results. Give PASS only when requirements cover the request, the gate passes, and the independent journey succeeds on the same candidate. Include a user-facing run command on PASS. On FAIL or BLOCKED, state the observed cause and the role that should resolve it. Retest changed candidates before revising the verdict.
