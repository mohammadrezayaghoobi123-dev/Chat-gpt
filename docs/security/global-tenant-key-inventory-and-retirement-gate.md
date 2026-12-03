# Global Tenant Key Inventory and Wrapping-Key Retirement Gate

## Status

Design specification only. The global registry, authoritative legacy backfill, inventory snapshots, retirement permits, and production enforcement are not implemented by this change. Master wrapping-key retirement remains prohibited.

## Security objective

A per-tenant rewrap completion is evidence only for the records visible to that TenantDirectory Durable Object. It is not evidence that every tenant or every encrypted envelope in the system has been discovered. The system MUST NOT retire an old master wrapping key based on per-tenant success counts, a registry row count alone, or a best-effort namespace scan.

## Trust boundaries

1. **TenantDirectory** owns one tenant's signing-key metadata and encrypted envelopes.
2. **TenantDirectoryRegistry** is the intended global inventory authority. It is a single logical Durable Object with durable, append-only tenant registration and migration evidence.
3. **Authoritative tenant source** is the system that actually creates tenant identities. Its export or signed manifest is the only acceptable source for proving the expected legacy tenant population. A Durable Object namespace does not provide a complete listing of all named instances.
4. **Admission Signer** owns wrapping-key cryptography and must reject retirement without a valid, unconsumed retirement permit.
5. **Independent approver** verifies the inventory evidence and authorizes retirement. A service-generated completion flag is not independent approval.

## Required registry record

Each tenant registration MUST contain:
- stable tenant ID;
- monotonically increasing registry generation;
- registration state (active, suspended, or retired);
- creation/update timestamps;
- source identity and source record/version;
- registration operation ID and idempotency digest;
- legacy-backfill provenance when applicable.

Registration is append-audited. Reusing an operation ID with different tenant/source data MUST fail closed. Tenant registration and the first tenant-scoped provisioning operation must be ordered so that a tenant cannot create key envelopes without a corresponding registry record.

## Authoritative legacy backfill

Backfill MUST start from an authoritative tenant-source export, not from a guessed list of Durable Object IDs.

The backfill manifest MUST include:
- source system and immutable source snapshot/version;
- snapshot creation time;
- expected tenant count;
- canonical sorted tenant-ID digest;
- manifest digest and signer identity;
- explicit exclusions with reasons;
- operator and independent reviewer attestations.

Every manifest tenant MUST be registered idempotently. The backfill is incomplete if any row is missing, duplicated, rejected, or has an unresolved identity mismatch. A zero-error run without an authoritative expected population is not completeness evidence.

## Inventory snapshot

An inventory snapshot MUST freeze:
- registry generation;
- authoritative source snapshot ID and expected tenant count;
- registered tenant count and canonical tenant-ID digest;
- each tenant's signing-key row count;
- each envelope's key ID and wrapping-key ID;
- all provisioning, rotation, emergency-replacement, and rewrap operations in progress;
- missing, malformed, unknown, and inaccessible records.

Any unresolved or inaccessible tenant makes the snapshot disputed or unknown, never complete. Any registry mutation after the snapshot invalidates the snapshot for retirement.

## Per-tenant rewrap receipt

A tenant receipt MUST bind:
- tenant ID and registry generation;
- rewrap operation ID and target wrapping-key ID;
- start and completion times;
- total scanned envelope count;
- total rewritten envelope count;
- final lexical cursor and terminal state;
- digest of the final tenant key inventory;
- append-only audit sequence range.

A tenant receipt is valid only when the tenant operation is completed, no rewrap remains in progress, and every persisted envelope references the target wrapping-key ID. Zero envelopes is valid only when the tenant's complete key table was scanned and the zero count is recorded.

## Retirement permit predicate

The Admission Signer MUST reject retirement unless all predicates are true:

1. authoritative source backfill is complete and independently attested;
2. source expected count equals registry tenant count;
3. source tenant-ID digest equals registry tenant-ID digest;
4. every registered tenant has exactly one valid receipt for the same target wrapping-key ID and registry generation;
5. no unknown, inaccessible, malformed, provisioning, rotation, emergency replacement, or rewrap state remains;
6. a fresh inventory snapshot proves zero envelope references to the retiring key;
7. registry generation has not changed since the snapshot;
8. the retirement permit is signed by a trust domain separate from the key being retired, is time-bounded, has a unique nonce, and has not been consumed;
9. an independent reviewer has attested to the evidence bundle.

Permit consumption and the retirement state transition MUST be atomic and idempotent. A retry with the same permit may return the committed result; a different request using the same nonce MUST fail. Missing evidence, stale generation, expired permit, signature failure, or any mismatch MUST fail closed.

## Explicit non-goals

- Do not infer the tenant population from Cloudflare namespace enumeration.
- Do not treat PR CI, a dry-run, or local tests as proof of production inventory completeness.
- Do not remove old master wrapping keys from Worker secrets or configuration as part of this PR.
- Do not claim global zero references from per-tenant rewrap completion.
- Do not auto-retire a wrapping key when a batch or registry counter reaches zero.

## Release gate

Until the registry, authoritative backfill, snapshot, receipt verification, independent approval, and Admission Signer permit enforcement are implemented and tested, the old master wrapping key MUST remain configured and available for decryption. This PR adds no retirement capability and does not authorize any live key/configuration change.
