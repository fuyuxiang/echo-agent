---
name: factory-architecture
description: "Design a standalone software factory product from the requirements artifact and hand it to implementation with traceable tasks."
metadata:
  echoagent-display-name: "软件架构设计"
---

# Factory architecture

Read [the handoff contract](../factory-requirements/references/factory-handoff.md), resolved relative to this Skill’s SKILL.md directory, and the run's `delivery/requirements.json`.

Write `delivery/design.md` with the simplest architecture that satisfies the requirements. Define the product entry point, runtime dependencies, and the data and behavior contracts that implementation and testing need. For each check, identify a way to observe the expected behavior through the normal entry point.

Finish the design with an ordered list of implementation tasks. Map each task to the relevant `REQ` and acceptance check IDs. Cover every required check and specify how a fresh installation or build starts the product. Return conflicts about product behavior to the requirements role.
