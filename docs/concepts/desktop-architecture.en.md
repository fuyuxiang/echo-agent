# Desktop architecture and data flow

Desktop combines a user interface, a host, an embedded engine, and local services that start on demand. The host manages interaction and resources. The engine handles inference and tool calls. They exchange requests and events through typed interfaces.

## Components and process boundaries

| Layer | Responsibility | Location |
| --- | --- | --- |
| Task UI | Conversations, plans, approvals, activity, deliverables | Desktop WebView |
| Host | Workspaces, configuration, persistence, lifecycle, system access | Local application process |
| Engine | Context, model calls, tool execution | Dedicated thread in the same process |
| Office and automation | Document generation, browser and computer actions | Local services or worker processes |
| External dependencies | Models, retrieval, external MCP, business services | Local or remote, as configured |

The host and engine use in-process ACP messaging. Browser and computer capabilities are exposed as task-bound local MCP tools.

## Data movement

[![Desktop level-1 DFD: user input, context stores, model service, tool results, and artifacts](../assets/readme/desktop-data-flow.en.svg)](../assets/readme/desktop-data-flow.en.svg)

This uses Yourdon / DeMarco notation: external rectangles, process circles, parallel-line stores, and named data arrows. Numbers identify processes, not execution order. Grouped stores do not imply identical access permissions.

Goals and selected files enter context. History, memory, and knowledge retrieval supply supporting material. Models return text or tool requests; the execution layer validates and performs operations, then feeds results into subsequent inference. State, history, and deliverables are retained separately.

## Local capability management

The host manages folder authorization, and the conversation displays file changes and diffs from tools. Office services generate files locally and return actual paths and receipts. Automation translates page structures, native controls, or screen observations into operations while checking task identity, permission, and target validity.

Capabilities have different conditions. Browser Use needs a detected browser and side-effect confirmation. Computer Use needs explicit task authorization and OS permissions. Task scope, model permissions, and OS access jointly affect the result.

## State and recovery

The host persists task and application state; the engine saves sessions. Expert groups maintain independent member contexts and retain delegation and summary records. Shutdown coordinates service cleanup and persistence, exposing recoverable save failures.

Restart can restore records without replaying interrupted operations. Automation resumes paused; interrupted group work requires inspection. Check actual saves or sends before retrying.

## Data boundaries

Working files and application records are mainly local. Personal knowledge and memory use on-device embedding and reranking models. Chat models, external MCP servers, and connectors can receive text, file contents, or screenshots needed for the task. Desktop and standalone Runtime manage memory independently. See the [Desktop guide](../desktop/index.md).
