# EchoAgent Runtime source maintenance

The desktop repository maintains the embedded Agent Cargo workspace under
`agent/`. Its entry crate is `echo-agent-runtime`. Crates, configuration, and
protocol identifiers use the EchoAgent namespace. The source repository,
revision, and license are recorded in [SOURCE.json](SOURCE.json).
[Runtime layout and integration contract](README.md)

## Desktop integration

- **Session recovery.** User message updates drain the replay log immediately,
  while buffered events and failed writes keep FIFO ordering. A continuation
  stores its first local prompt index separately from the compaction boundary.
  Title recovery uses that index so the new title comes from the continuation's
  own prompt. [Title recovery scope](crates/echo-agent-runtime/src/session/title_recovery_scope.rs)
- **Prompt cancellation.** The desktop passes `reportStalePrompt` when cancelling a
  named prompt so it can distinguish a stale request from a completed cancellation.
  An admission ticket also lets the host withdraw a prompt during preparation.
  Ticket validation and actor enqueue share a lock with withdrawal.
  [Desktop Harness](../src-tauri/src/harness/)
- **Provider streams.** Anthropic Messages and OpenAI Responses end on their
  protocol terminal events. A Messages stream that ends before `message_stop`
  fails, and visible output ends automatic retry eligibility. An incomplete
  Responses turn stops before its tool items reach dispatch.
  [Sampler](crates/echo-agent-sampler/)
- **Memory.** Recall can include unpinned active facts for the current workspace
  within its context budget. Automatic processing checks the live setting before
  starting work. Source attribution uses full session IDs. The memory ledger
  matches repeated saves by the full fact and retains IDs when title formats
  differ. [Memory crate](crates/echo-agent-memory/)
- **Configuration and builds.** The Runtime watches canonical data-home paths
  for configuration and provider changes. The Protobuf helper resolves the
  selected `protoc` executable, tracks `PATH` and `PROTOC`, and writes descriptor
  and dependency output in a temporary directory.
  [Protobuf helper](crates/echo-agent-proto-build/)

## Updating the source snapshot

Integrate changes in a separate checkout and update the tracked source together
with `SOURCE.json`, `SOURCE_REV`, and the attribution in `THIRD_PARTY_NOTICES.md`.
Use the namespace helper as needed. Keep the notes for the Runtime version
declared in the crate manifest.
[Namespace helper](../scripts/rename-runtime-namespace.sh) · [Current Runtime notes](crates/echo-agent-runtime/CHANGELOG.md)

From the desktop repository root, use the following entry points.

| Command | Coverage |
| --- | --- |
| `node scripts/verify-agent-source.mjs` | Source tree, namespace, and required vendored dependencies |
| `pnpm test:runtime:rust` | Runtime library, mixed ACP and durable session storage integration, selected Core and Tools tests, and the Sampler stream and model policy targets |
| `pnpm test:memory:rust` | Memory crate tests in an isolated profile |
| `pnpm test:rust` | Desktop host tests |
| `cargo test --locked --manifest-path agent/Cargo.toml -p echo-agent-proto-build --lib` | Protobuf tool lookup and temporary output |

[Development and native validation](../docs/testing.md)
