# Contributing to the documentation

The site uses MkDocs Material, bilingual Markdown, and SVG / Mermaid diagrams. Chinese is the default language. English pages cover the same topics and feature boundaries.

## Choose the right page

| Reader’s question | Where to answer | What to include |
| --- | --- | --- |
| Is this project useful to me? | Repository README | One concrete use case, a choice of Desktop or Runtime, and a working example |
| How do I try the Python package? | Runtime README | The PyPI install, expected result, and links to source builds and deployment. Use absolute links because PyPI renders this file |
| How do I start? | Quickstart | Requirements, one working path, a copyable prompt, and an observable result |
| How do I complete a task? | Guide | Inputs, steps, output, how to check it, and a short recovery path |
| How does it work? | Concept | Responsibilities, data flow, and design trade-offs |
| Which values are supported? | Reference or integration | Interface, versions, defaults, and platform support |
| What if a step fails? | Operations | Symptom, diagnosis, recovery, and a verification step |

## Write for the next action

- Identify the product in the title, navigation, or opening sentence. Link across products where a reader actually needs to choose.
- Name the interface that exposes the feature. For example, “Gateway receives text tasks. Python applications delegate through `A2AClient`.” Put transport details in the [A2A guide](../integrations/a2a.md).
- Keep requirements that affect success, cost, privacy, or data loss next to the relevant step. Explain modes and default values next to their configuration examples. Put alternate startup paths in [Runtime modes](../operations/runtime-modes.md).
- Give a concrete recovery action. For a file access error, tell the reader how to check the workspace and allowed directories. For an upload, explain how to confirm delivery.
- Keep the two languages aligned on examples, prerequisites, defaults, and expected results. Link to one canonical procedure instead of repeating it on each landing page.

When reviewing a translation, compare command options, configuration keys, code examples, recovery steps and internal links. Run each example from its documented working directory. For release notes, keep the same versions, dates and compatibility notices in `echo-agent-runtime/CHANGELOG.md` and `echo-agent-runtime/CHANGELOG.en.md`.

## Verify facts

Check installation against package metadata and build scripts, CLI flags against the parser, and defaults against both the schema and packaged overrides. Verify UI names where the operation runs. Desktop uses TOML and an embedded Rust engine. Runtime uses YAML and Python. Check each interface independently.

## Diagram conventions

| Purpose | Diagram | Requirements |
| --- | --- | --- |
| Systems and external dependencies | C4 system context | Name Person, Software System, and relationship meanings; omit source modules |
| Expand a running unit | C4-style components | State scope; distinguish components, external entities, stores, optional features |
| Interaction order | UML sequence | Participants, lifelines, solid requests, dashed returns, alt / opt / loop / par fragments |
| Lifecycle | UML state | Initial state, states, event/condition transitions; final nodes only for actual termination |
| Control flow | Standard flowchart | Terminals, processing rectangles, decision diamonds, labeled outcomes |
| Data movement | Yourdon / DeMarco DFD | External rectangles, process circles, parallel-line stores, data-named arrows |

Provide scope and a legend where needed. DFD numbers are not step order. Dependencies do not imply shared state. Decision conditions belong on branches. Do not draw unsupported directions. Color supplements explicit meaning.

SVG uses readable text, arrows, and vector shapes. Mermaid uses the relevant diagram grammar. Inspect both languages for clipping, crossings, boundaries, fonts, and narrow-screen scaling. Generator checks do not replace visual review.

## Generate and preview

From the repository root:

```bash
python -m pip install -e "./echo-agent-runtime[docs,dev]"
python -m echo_agent.config.docgen --output-dir docs/reference --lang both
mkdocs serve
```

Open the local URL printed by `mkdocs serve`. Generate configuration references before preview and strict builds; do not edit generated references manually.

## Verify before submitting

```bash
python scripts/generate-readme-diagrams.py --check
python -m pytest scripts/tests/test_docs_structure.py echo-agent-runtime/tests/test_docs_consistency.py
mkdocs build --strict
```

Check built internal links and inspect bilingual landing, onboarding, and diagram pages in a browser. The documentation workflow checks links after building and deploys Pages after a push to the primary branch.

## Files and generated artifacts

Chinese pages use `docs/section/page.md`; English uses `page.en.md`. Maintain navigation in `mkdocs.yml`, preserve stable routes, and link new content from relevant entry pages.

The generator maintains `docs/reference/configuration.md`, its English counterpart and examples under `docs/assets/generated/`. Architecture, flowchart, and DFD SVGs under `docs/assets/readme/` are maintained by `scripts/generate-readme-diagrams.py`. Update diagram sources and explanations when relations change.
