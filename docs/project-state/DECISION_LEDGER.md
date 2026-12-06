# Master Brain Decision Ledger

- Document ID: MB-DEC-001
- Version: 1.0.0-draft
- Snapshot date: 2026-12-07

| Decision ID | Date | Decision | Rationale / evidence | Approval source | Status |
|---|---|---|---|---|---|
| MB-DEC-001 | 2026-12-07 | Preserve the established layered and domain-island architecture; current PR structure must not redesign it | Explicit owner instruction; architecture baseline recorded in PROJECT_STATE.md | Owner instruction in project conversation | ACTIVE |
| MB-DEC-002 | 2026-12-07 | All previously planned capabilities removed, omitted, simplified, or excluded during recent integration must be inventoried and restored where required | Explicit owner instruction; PR #603/#561 conflict demonstrates need for a formal register | Owner instruction in project conversation | ACTIVE |
| MB-DEC-003 | 2026-12-07 | Establish durable cross-chat continuity through canonical project state, capability registry, decisions, evidence, and execution checkpoints | Explicit owner instruction about interrupted chats and repeated context loss | Owner instruction in project conversation | ACTIVE |
| MB-DEC-004 | 2026-12-07 | Preserve OpenClaw as an optional local/external runtime adapter behind shared Task, Identity, Capability, Lease, Result, and Audit contracts; do not replace the internal Executor or transfer Ledger authority | Earlier owner architecture requirement; PR #603 deletes OpenClaw assets and PR #561 excludes external runtimes | Prior owner decision; latest preservation instruction reconfirms no silent removal | ACTIVE — refined by MB-DEC-009 |
| MB-DEC-005 | 2026-12-07 | Do not modify protected API/data contracts without explicit approval | Existing repository freeze rules and owner constraints | Existing project governance | ACTIVE |
| MB-DEC-006 | 2026-12-07 | PR #5 and #12–17 in MCP Hub remain read-only and outside current write scope | Explicit prior owner boundary | Prior owner instruction | ACTIVE |
| MB-DEC-007 | 2026-12-07 | Hostile review replaces mandatory independent-human-review prerequisite; do not claim independent review without evidence | Explicit owner instruction | Prior owner decision | ACTIVE |
| MB-DEC-008 | 2026-12-07 | No Main/Production mutation, merge, or deployment as part of this baseline work | Existing safety boundary; current work is audit/docs-only | Existing owner authorization boundary | ACTIVE |
| MB-DEC-009 | 2026-12-07 | OpenClaw is preserved as an optional runtime adapter but deferred from the critical path until reliable access is available; core Master Brain must operate without it | Owner confirms OpenClaw was removed because access/use had not been achieved; owner approves optional/deferred scope | Owner confirmation in project conversation; full decision in OPENCLAW_OPTIONAL_RUNTIME_DECISION.md | ACTIVE |

## Change control

A decision may be changed only by a new dated entry that cites the owner approval, affected capability IDs, impact analysis, and resulting repository artifacts. Never overwrite historical decisions. If two decisions conflict, preserve both, mark the conflict DISPUTED, and ask for the narrowest necessary owner resolution before an irreversible action.

## Decision refinement — MB-DEC-009

OpenClaw is not a mandatory dependency and is not on the critical path. Its optional adapter capability remains part of product scope. Operational state is NOT_ESTABLISHED. The adapter may not own or mutate Ledger-controlled Task/Lease state. See docs/project-state/OPENCLAW_OPTIONAL_RUNTIME_DECISION.md for binding acceptance criteria and boundaries.
