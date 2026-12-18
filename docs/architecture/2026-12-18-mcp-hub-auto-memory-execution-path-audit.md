# MCP Hub Auto-Memory Execution-Path Audit

- **Date:** 2026-12-18
- **Status:** Static source audit; no runtime behavior executed
- **Parent:** PR #734 head `aa4e12f55941bc0ada772026ae329e0a6beaa771`
- **Inspected source repository:** `Activi-AI/Master-Brain-MCP-Hub`, indexed commit `28b24810c8dd2eed8eb3ac4881cc502e5df3160e`
- **Write boundary:** Source repository inspected read-only; no changes made there.
- **No operational changes:** No runtime, external provider, secrets, database, deployment, merge, or production changes.

## 1. Executive finding

**Auto-Memory is implemented as a callable class method but is not wired into the inspected MCP Hub execution path.**

The method `AutoMemoryMiddleware.processInteraction(request, response, source)` is defined in `src/middleware/auto-memory.ts`. Repository code search for `processInteraction` returned only that definition and no call sites. The Hub entrypoint `src/index.ts` imports `getAutoMemory`, but uses it only for:
- `auto_memory_status` (read status);
- `auto_memory_config` (update configuration);
- startup logging of the enabled flag.

No inspected request handler, tool wrapper, transport callback, or middleware registration invokes `processInteraction`.

Therefore, the checked-in source does not establish automatic capture of MCP conversations or tool interactions. The existence of an enabled flag, class, prompt, or status tool is not proof of an active capture pipeline.

## 2. Evidence ledger

| Evidence | Source | Observed behavior |
|---|---|---|
| Capture method | `src/middleware/auto-memory.ts`, blob `cb5284a5fbb53502554d2ea5eebf24afbd50a04f` | Defines `processInteraction(request, response, source)`; calls Anthropic analysis and then `brain.save()` when importance/confidence rules pass. |
| Repository call-site search | GitHub code search for exact `processInteraction` in `Activi-AI/Master-Brain-MCP-Hub` | Only the method definition was returned; no invocation/call site was found. Search index scope is a limitation, not a proof over unindexed content. |
| Hub entrypoint | `src/index.ts`, blob `f0ba4be023588eebc0501da3df417c0052bb1d3b` | Imports `getAutoMemory`; tool handlers call `getStatus()` and `updateConfig()`; startup logs config enabled state. No `processInteraction()` invocation or registration is present in the fetched file. |
| Save tool | `src/tools/save.ts`, blob `eeda2f659bd04149a684b2ec65e075c2a2068d15` | Explicit MCP `brain_save` tool persists caller-supplied content; it is not an automatic interaction observer. |
| Entry types | `src/types/index.ts`, blob `49605a09d0fc4c085e5a4d743c26d94748a5ce20` | `MemorySource` contains tool/session/project/file/user fields; type definitions do not provide event capture. |

## 3. Impact and failure modes

- **False capability claim:** UI/status may report Auto-Memory enabled even though no automatic interaction event is routed to the analyzer.
- **Silent non-capture:** User interactions may never be analyzed or persisted, while startup logs can suggest the feature is active.
- **Misleading telemetry:** `sessionCounts` remains zero unless an external, unlocated caller invokes the class method.
- **No completeness guarantee:** Even after wiring a call site, a single MCP server cannot claim universal capture of all conversations or other tools unless those systems explicitly forward events under a documented contract.
- **Potential privacy risk if wired naively:** Passing complete prompts/responses to an external model requires explicit data minimization, redaction, consent/policy, and retention controls. This audit does not authorize enabling such forwarding.

## 4. Atomic remediation requirements

Do not simply add a call to `processInteraction` around every MCP request without a defined event boundary. First decide and document which events are eligible for capture.

Required sequence:

1. Define an explicit opt-in event contract: source, session identity, project identity, content bounds, allowed event classes, redaction, and retention.
2. Define exactly which Hub events are observable (e.g. selected MCP tool invocations/results) and state explicitly that this is not universal conversation capture.
3. Add a single, testable capture adapter at the approved event boundary; it must not block or corrupt the primary MCP response path.
4. Add deterministic tests proving eligible events call the adapter and excluded/disabled events do not.
5. Add tests for provider failure, malformed analysis output, timeout, duplicate delivery, process restart, and session isolation.
6. Make status distinguish `configured`, `wired`, `active`, `disabled`, and `degraded`; never equate `enabled=true` with working capture.
7. Add privacy tests proving sensitive fields are redacted or excluded before external analysis.
8. Verify exact SHA with typecheck, unit tests, integration tests, and an isolated end-to-end fixture before any staging consideration.

## 5. Existing contract interactions

- PR #733 defines a proposed BrainEntry API v1 but does not implement it.
- PR #732 specifies fail-closed auth behavior but does not implement it.
- PR #734 records Backend dependency closure and health error disclosure risks.
- This finding is a separate Hub-side orchestration defect: the capture method is not connected to the entrypoint execution flow in the inspected source.
- Tenant identity, authorization, retention, and provider data-processing policies remain unresolved.

## 6. Disposition

- Capture method exists: **CONFIRMED**.
- Invocation found in inspected entrypoint: **NO**.
- Repository indexed call-site search: **definition only; no caller returned**.
- Automatic capture of every conversation: **NOT ESTABLISHED**.
- Runtime verification: **NOT RUN**.
- Source implementation: **NOT CHANGED**.
- Privacy/consent approval for automatic external analysis: **NOT ESTABLISHED**.
- Merge/deploy/production: **NOT PERFORMED**.

This is an audit artifact, not an implementation or proof that no external integration outside the inspected repository exists.
