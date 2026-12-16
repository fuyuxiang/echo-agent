# Architecture

Desktop runs tasks in the desktop app. Runtime handles terminal sessions, incoming messages, and API calls in a Python process. Both use an [agent loop](agent-loop.md) to combine context, model requests, and tool calls.

## System context

[![C4 context: users access Desktop and Runtime independently; both call configured model and tool services](../assets/readme/architecture.en.svg)](../assets/readme/architecture.en.svg)

This C4-style context view names system types and responsibilities. Directed solid lines show requests, with responses returning through the interaction. Dashed outer boundaries group usage or deployment scope.

| Area | Desktop | Standalone Runtime |
| --- | --- | --- |
| Entry points | Conversations, projects, expert groups | Terminal, channels, Gateway |
| Engine | In-process Rust engine | Standalone Python engine |
| Host | Windows, workspaces, local services, lifecycle | Composition, channels, scheduling, service lifecycle |
| Interface | Desktop application | Gateway Dashboard; CLI/TUI |
| Extensions | Embedded tools, Desktop MCP, skills, plugins | Built-in tools, MCP, skills, Python plugins |
| State | Application data and working directories | Instance workspace and storage |

Each product manages its own configuration, sessions, and memory. You can use Desktop on its own. To integrate an application with Runtime, connect to [Gateway](../integrations/gateway/index.md).

## Runtime components

[![Runtime components: adapters and Gateway connect to the bus; the loop uses context, models/tools, and memory/skills](../assets/readme/runtime-architecture.en.svg)](../assets/readme/runtime-architecture.en.svg)

This view expands Python Runtime only. Solid arrows carry requests or data; dashed arrows show dependencies. Gateway is optional.

| Component | Responsibility | Purpose |
| --- | --- | --- |
| Channel adapters | Normalize input and format replies | Reuse execution while isolating platform differences |
| Gateway | HTTP, WebSocket, authentication, management | Share an instance with browser and application clients |
| Event bus | Dispatch input and output events | Decouple intake, execution, and delivery |
| Agent loop | Coordinate sessions, context, inference, tools, finalization | Turn goals into controlled operations |
| Context management | Select history, memory, knowledge, skills | Fit relevant information into a finite window |
| Models and tools | Request reasoning; validate, approve, execute operations | Separate decisions from actions |
| Persistence | Retain sessions, memory, traces, task state | Enable continuity, inspection, and recovery |

## Task interactions

```mermaid
sequenceDiagram
    actor U as User or client
    participant E as Entry layer
    participant A as Agent loop
    participant C as Context management
    participant M as Model service
    participant P as Permission checks
    participant T as Tool
    participant S as Persistent storage
    U->>E: Submit goal and input
    E->>A: Normalized task event
    A->>C: Request turn context
    C->>S: Read relevant history, memory, knowledge
    S-->>C: Available content
    C-->>A: Budgeted context
    loop While task state and budget permit
        A->>M: Context and execution feedback
        M-->>A: Text or tool request
        opt Tool requested
            A->>P: Check scope, policy, approval
            alt Allowed
                P-->>A: Allow
                A->>T: Execute validated operation
                T-->>A: Result or error
            else Denied
                P-->>A: Denial reason
            end
        end
    end
    A->>S: Save session and execution result
    A-->>E: Final result and completion state
    E-->>U: Reply and deliverables
```

This UML sequence shows a typical tool-using task. Approval may require user input. Tasks without tools skip that branch. Streaming and progress can arrive earlier; final completion must match actual execution state.

## Lifecycle and operating modes

Startup prepares configuration, models, storage, Agent, channels, and optional services. Shutdown coordinates cancellation, persistence, and cleanup. Foreground execution and Gateway share this lifecycle. Attached CLI/TUI clients do not create another engine.

A single Runtime owns each workspace. Define storage, workspace, and credential boundaries before scaling or serving different trust domains. See [Runtime modes](../operations/runtime-modes.md) and [Security](security-model.md).

## How Harness tracks and recovers runs

Harness tracks context assembly, model calls, and tool execution. Startup checks for unfinished runs.

```mermaid
flowchart TD
    E[InboundEvent: session/cron/subagent/maintenance lane] --> L[LaneScheduler multi-lane scheduling]
    L --> C[ContextStage: layered token budget]
    C --> C2[Skill Index / load_skill]
    C --> C3[Typed Rolling Compaction + Preserve List + Memory Flush]
    C --> C4[Memory Recall: BM25 + vector + recency/provenance/conflict rerank]
    C --> I[InferenceStage: LLM + tool loop]
    I --> P[ToolExecutionPipeline]
    P --> CAP[CapabilityPolicy: path/domain/command policy]
    P -.-> REV[Optional adversarial review]
    REG -.-> SB[Optional local OS isolation for exec]
    P --> REG[ToolRegistry: IdempotencyGuard + RunBudget + CircuitBreaker]
    P --> AUD[TamperEvidentAuditLog redacted hash chain]
    I --> J[RunJournal: SQLite WAL append-only]
    I --> TE[GenAITelemetry OTel spans/metrics]
    J -.-> RT[RawTraceExporter Python API]
    J --> CR[Crash recovery / Fork / Diff]
```

### Defaults and recovery

- `harness.enabled` defaults to true. Disabling it turns off durable execution, the tool pipeline, and layered context budgeting. With Harness enabled, use `tool_pipeline_enabled` and `context_budget_enabled` to control the latter two separately. Disabling only `journal_enabled` keeps events in memory. Workspaces with SQLite still persist receipts and approvals.
- `harness.budget.max_steps` defaults to 0, preserving the main loop and artifact-only closing rounds. A positive value caps the combined rounds. Model calls and tool retries share the remaining time. Input is estimated before sending, and output is limited to the remaining allowance. The Runtime estimates cost from reported usage and local pricing. A single call can exceed its estimate. Models without pricing may count as zero cost.
- `permissions.approval.wait_timeout_seconds` controls how long this turn waits. `harness.approval_ttl_seconds` controls approval expiry, with 0 disabling automatic expiry. Failed notifications close the approval.
- Budget stops and cancellations have separate end states. Replay shows progress. Budget snapshots contain counters and the stop reason. Follow the continuation prompt when a resumable report draft exists. Reconcile uncertain writes before explicitly authorizing a single retry.
- `/context inspect` shows estimates for the last request in this session and clears on reset. Use provider records for billing. `echo-agent doctor` checks the selected workspace and storage offline.

## Continue reading

[Desktop architecture](desktop-architecture.md) explains local hosting; [Agent loop](agent-loop.md) explains action selection; [Events and delivery](events-delivery.md) distinguishes execution from delivery.
