# Skill evolution and evaluation

Runtime can turn recurring task patterns into proposed skill improvements. It compares each candidate with the existing skill on the same cases. The change affects skill instructions or availability and leaves the model weights intact.

## From experience to candidates

Task records capture the goal, tool calls, outcome, usage, and quality signals. Runtime looks for recurring problems or effective techniques and proposes creating, editing, or disabling a skill. Candidates remain separate from the live library.

[![Runtime memory and evolution flow with processing rectangles, decision diamonds, and labeled branches](../assets/readme/memory-evolution.en.svg)](../assets/readme/memory-evolution.en.svg)

Memory recall is on the left and evolution on the right. They manage facts and methods separately.

## Admission and comparison

Candidates undergo format, dependency, and content-risk checks before review or evaluation according to policy. Evaluation compares baseline and candidate skill copies on the same dataset, avoiding direct modification of live skills during experiments.

Evaluation uses separate skill snapshots, sessions, SQLite state, and temporary files. External tools still run with their configured permissions. Restrict their access when selecting test cases.

Promotion depends on regression checks, the quality difference, evaluation reliability, cooldown, and the review policy. If the live library changes during evaluation, reassess the candidate against the new baseline.

## Candidate lifecycle

```mermaid
stateDiagram-v2
    state "Pending" as Pending
    state "Evaluating" as Evaluating
    state "Needs review" as Review
    state "Promoted" as Promoted
    state "Rejected" as Rejected
    state "Rolled back" as RolledBack
    [*] --> Pending : Candidate generated
    Pending --> Review : Risk or policy requires review
    Pending --> Evaluating : Evaluation prerequisites met
    Pending --> Rejected : Validation failed
    Evaluating --> Rejected : Failed or below policy
    Evaluating --> Review : Passed but confirmation required
    Evaluating --> Promoted : Passed and application allowed
    Review --> Evaluating : Review permits evaluation
    Review --> Rejected : Candidate declined
    Promoted --> RolledBack : Manual rollback
```

## Enable review and rollback

Skill evolution is off by default. Prepare representative cases first. To review changes before promotion, configure Runtime as follows.

```yaml
evolution:
  enabled: true
  auto_promote: false
```

With evolution enabled, `auto_promote` defaults to `true` and `candidate_review_required` to `false`. With automatic promotion off, candidates enter `needs_review` first. Running `echo-agent evolution promote ID` evaluates the candidate. Setting `candidate_review_required: true` separately holds a candidate for review even after a successful evaluation. Evaluations make additional model calls and can incur charges.

Use `echo-agent evolution list-candidates` to list proposals and `echo-agent evolution show-candidate ID` to inspect one. Check regressions before promotion. To revert a promoted skill, run `echo-agent evolution rollback SKILL_NAME` and check the restored version. Rollback uses a reverse change or a retained snapshot.

See the [CLI reference](../reference/cli.md) for manual evaluation, promotion, and rollback, and [Using skills](../integrations/skills/using-skills.md) for installing existing skills.
