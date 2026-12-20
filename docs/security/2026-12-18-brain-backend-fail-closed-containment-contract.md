# Brain Backend Fail-Closed Containment Contract

- **Date:** 2026-12-18
- **Status:** Remediation specification; implementation and runtime verification NOT PERFORMED
- **Parent evidence:** Cross-Repository Memory Contract Reconciliation Audit, PR #731
- **Scope:** Authentication configuration containment for Brain Backend protected routes and MCP Hub connected mode.
- **Explicit exclusions:** No identity architecture selection, Tenant schema migration, secret rotation, deployment, merge, or production authorization.

## 1. Objective and security invariant

Remove the configuration-dependent authentication bypass identified in the inspected Backend source.

**Invariant:** No protected Brain route may execute its handler unless the server has validated a configured authentication mechanism and the request has presented a valid credential. Missing or malformed server configuration must never downgrade a protected route to anonymous access.

This contract is a containment layer only. A single shared bearer token does not establish user identity, tenant membership, project authorization, or row-level isolation.

## 2. Configuration state machine

The Backend must evaluate authentication configuration before accepting protected traffic.

| Configuration state | Startup/readiness disposition | Protected route disposition |
|---|---|---|
| Required credential absent | Not ready; explicit configuration error | Deny; no handler execution |
| Credential empty/whitespace | Not ready; explicit configuration error | Deny; no handler execution |
| Credential malformed or unsupported format | Not ready; explicit configuration error | Deny; no handler execution |
| Exactly one supported credential configured | Ready only for the explicitly declared single-token containment mode | Continue to credential validation |
| Multiple competing credential sources configured | Not ready until precedence is explicitly defined | Deny |
| Credential valid | No identity/tenant implication | Continue only to existing route-level containment |
| Credential missing, malformed, or incorrect | Server remains configured; request denied | 401; no handler execution |

Do not echo credential values in logs, health responses, error bodies, or diagnostics. Configuration errors may identify the variable name and failure class only.

## 3. Request validation contract

For every protected route:

1. Require exactly one Authorization header.
2. Require the supported Bearer scheme and a non-empty token.
3. Reject duplicate Authorization headers, malformed scheme syntax, leading/trailing token whitespace, and empty values.
4. Compare secrets using a vetted constant-time comparison primitive after validating equal-length byte representations.
5. On missing/invalid request credentials, return a generic 401 response without disclosing whether a resource exists.
6. If server authentication configuration is absent or invalid, the service must be not-ready and protected requests must fail closed (503 at the service boundary is acceptable); it must never call the protected handler.
7. Apply the same middleware to every protected read, write, and delete route. Public health/readiness endpoints must disclose no secret or protected data.

A valid shared token in this phase is only a coarse service gate. Do not treat it as an authenticated end-user principal or use caller-supplied tenant/project fields as authorization.

## 4. MCP Hub connected-mode contract

The Hub must distinguish explicit disconnected mode from connected mode.

- Connected mode requires both a valid BRAIN_API_URL and a non-empty BRAIN_API_KEY.
- If exactly one is configured, startup/config validation fails; do not silently omit Authorization.
- If neither is configured, the process may start only in an explicitly declared disconnected/local mode. All Backend-dependent tools must report unavailable and must not make unauthenticated network requests.
- A configured URL with missing credentials is never an implicit anonymous mode.
- Do not log BRAIN_API_KEY; redact Authorization headers from request/exception logging.
- A remote 401/503 must remain a failed operation. Do not convert it into successful empty search/recent/stats data.

This connected-mode gate does not select OIDC or a shared-principal architecture. That platform identity decision remains open.

## 5. Required regression tests

### Backend configuration tests

- Missing API_TOKEN (or the chosen required secret source) causes not-ready state.
- Empty and whitespace-only credential values cause not-ready state.
- Malformed configuration fails startup/readiness closed.
- No protected handler executes in any invalid-configuration case.
- A valid configured token permits the middleware to continue.
- Missing Authorization returns 401.
- Wrong scheme, empty bearer value, malformed header, duplicate header, and incorrect token return 401.
- Valid token is accepted without logging or reflecting the token.
- Every protected route is covered, including append/search/recent/stats/delete if present.
- Health/readiness endpoints reveal only safe status and never credentials.

### MCP Hub configuration tests

- URL and key both present enables connected mode.
- URL only, key only, empty key, and malformed URL fail connected-mode validation.
- Neither configured selects explicit disconnected mode only.
- Disconnected mode makes zero Backend network calls.
- Connected requests always include Authorization.
- 401/503 responses propagate as failures; they are not converted into empty successful results.
- Logs and thrown errors redact the key and Authorization header.

### Negative and abuse tests

- Concurrent requests cannot bypass the middleware.
- Header casing and whitespace variations cannot create an alternate unauthenticated path.
- Duplicate headers cannot be interpreted differently by proxy and application layers.
- A valid service token does not grant cross-tenant access or prove tenant identity.
- Request-body tenant_id, project_id, user_id, and source values are never accepted as authenticated claims.

## 6. Acceptance evidence required before calling containment implemented

All evidence must be tied to the exact tested commit SHA:

1. Source diff proves every protected route is behind the same fail-closed gate.
2. Automated Backend tests demonstrate the full configuration/request matrix above.
3. Automated Hub tests demonstrate connected/disconnected behavior and failure propagation.
4. Dependency installation and test commands are reproducible from the declared manifest and lockfile.
5. CI run IDs and job conclusions are recorded for that exact SHA.
6. A staging smoke test proves deployed configuration behavior without exposing credentials.
7. Security review confirms logs, health endpoints, and errors do not disclose secrets.

A passing unit test alone does not establish staging behavior. A successful build alone does not establish route coverage. A configured bearer token alone does not establish tenant isolation.

## 7. Rollout and rollback constraints

- Implement first in an isolated branch with tests.
- Do not rotate or create production secrets as part of this specification.
- Do not change database schema or migrate existing memory records in this phase.
- Do not enable multi-tenant traffic.
- Do not merge or deploy until the exact commit evidence and separately authorized identity/tenant design exist.
- Rollback must restore the previous application artifact only in a controlled non-production test; it must not restore fail-open behavior as an accepted production state.

## 8. Unresolved decisions and boundaries

- Shared service principal versus independent user/workload identity federation remains undecided.
- Tenant membership source, project authorization, and data ownership remain undecided.
- Canonical BrainEntry API version and legacy /memory/* compatibility remain separate contract work.
- Backend runtime deployment and public reachability remain UNKNOWN.
- This document does not modify the source repositories Activi-AI/Master_Brain or Activi-AI/Master-Brain-MCP-Hub; write access to those repositories was not established.
- No code, secrets, database, Cloudflare resources, deployment, or production state was changed.

## 9. Disposition

**Fail-closed remediation design: SPECIFIED. Implementation: NOT IMPLEMENTED. Automated tests: NOT RUN. Staging: UNKNOWN. Tenant authorization: NOT ESTABLISHED.**

This contract narrows the next implementation task without pretending that the source defect has already been repaired.
