# Master Brain Cross-Session Conversation Continuity Protocol

- Document ID: MB-CONT-001
- Version: 1.0.0-draft
- Snapshot date: 2026-12-07

## Purpose

Prevent project work from restarting from memory fragments when a ChatGPT conversation becomes unavailable or a new chat is required. The source-controlled project records are the durable continuity mechanism; a chat thread is only a working interface.

## Canonical records

Before starting new work, recover and reconcile these files:

1. docs/project-state/PROJECT_STATE.md — project identity, repositories, stage, constraints, authoritative refs.
2. docs/architecture/MASTER_BRAIN_CAPABILITY_DEPENDENCY_REGISTRY_V1.md — capability owners, dependencies, source and operational states.
3. docs/project-state/CAPABILITY_PRESERVATION_POLICY.md — non-removal rules.
4. docs/project-state/DECISION_LEDGER.md — approved decisions and historical rationale.
5. docs/project-state/OPENCLAW_OPTIONAL_RUNTIME_DECISION.md — binding MB-DEC-009 scope, deferral, adapter constraints and activation criteria.
6. docs/project-state/EXECUTION_CHECKPOINT.md — last verified action and next safe action.
7. docs/project-state/EVIDENCE_LEDGER.md — exact-SHA source, CI and runtime evidence.
8. docs/project-state/REGRESSION_AND_REMOVAL_REGISTER.md — deleted, excluded, reduced, disputed and restored capabilities.

If an equivalent authoritative artifact exists in another repository, compare it and record ownership; do not create a competing source of truth.

## Mandatory startup recovery

At the start of every new project chat/session:

1. Identify the three canonical repositories and read their current default branch SHAs.
2. Read the canonical project state, checkpoint, decision ledger, OpenClaw optional-runtime decision, capability registry and regression register from the current authorized branch.
3. Verify that every cited PR head/base SHA still matches GitHub. Refresh stale refs before acting.
4. Reconstruct the active PR dependency graph; identify parent/child chains and independent branches.
5. Load the latest exact-head workflow evidence, including skipped/failed jobs.
6. Compare the last checkpoint against current repository state; detect drift, new commits, closed/merged PRs, changed contracts and newly deleted files.
7. Resume from the last verified incomplete action. Do not repeat completed work unless verification shows it is stale or invalid.
8. If state is contradictory or incomplete, preserve the uncertainty and perform read-only reconciliation before writes.

## Mandatory checkpoint updates

Update EXECUTION_CHECKPOINT.md and EVIDENCE_LEDGER.md after:
- each material audit or hostile-review conclusion;
- each source edit or test run;
- each PR creation, rebase, close, merge or status change;
- each cross-repository contract decision;
- each verified runtime operation;
- any blocker, rollback, regression or capability-status transition.

Every checkpoint must contain exact repository, branch, SHA, changed paths, command/workflow/test evidence, result, limitations, and next safe action.

## Work execution rules

- Work in atomic units with isolated branches and traceable commits.
- Do not assume a prior assistant summary is authoritative when GitHub source evidence is available.
- Do not overwrite or erase historical decisions; append a new decision and explain supersession.
- Never silently drop requirements when rewriting docs, plans, prompts, schemas or tests.
- Treat deferred capabilities as preserved scope, not canceled scope. In particular, OpenClaw is an optional runtime under MB-DEC-009 and is not a core dependency.
- Preserve PR5 and PR12–17 MCP Hub read-only boundary unless explicitly changed by the owner.
- No Main/Production mutation, protected-contract edits, merge or deployment without the applicable explicit authorization.
- Hostile review must test assumptions, counter-evidence, failure modes, contradictions, abuse cases, rollback and recovery.
- Do not mark unknown outcomes as success or failure.
- Keep software artifacts in English and user-facing reports in Persian.

## ChatGPT interface limitation

This protocol cannot guarantee that the ChatGPT application keeps a particular conversation open, prevents session interruptions, or automatically transfers hidden conversation context into a new chat. It makes the project state independently recoverable from version-controlled records.

## Recovery prompt

Paste this into a new chat:

"ادامه پروژه Master Brain را طبق docs/project-state/CHAT_CONTINUITY_PROTOCOL.md انجام بده. ابتدا از GitHub آخرین PROJECT_STATE.md، EXECUTION_CHECKPOINT.md، DECISION_LEDGER.md، CAPABILITY_PRESERVATION_POLICY.md، REGRESSION_AND_REMOVAL_REGISTER.md، EVIDENCE_LEDGER.md و رجیستری قابلیت‌ها را بخوان. SHA شاخه‌ها و PRها را زنده بررسی کن، تعارض‌ها و محدودیت‌ها را حفظ کن، کار را از آخرین checkpoint تأییدشده ادامه بده و هیچ کاری را از صفر شروع نکن. هیچ قابلیت مصوبی را بدون تأیید صریح من حذف یا ساده نکن. Main، Production و قراردادهای محافظت‌شده را تغییر نده."

## Protocol completion criteria

The protocol is considered operationally adopted only when:
- canonical records are committed on an authorized branch;
- a fresh-chat recovery has been rehearsed using the recovery prompt;
- current SHAs and checkpoint are reconciled without relying on chat memory;
- a deliberately stale or contradictory record is detected and flagged;
- no completed task is duplicated and no active constraint is lost.
