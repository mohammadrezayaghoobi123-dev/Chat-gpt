# Exact-Head CI Evidence — Phase 02

**Evidence baseline:** Chat-gpt PR #706 head `d2475e6d2bc2573cf324f2d2c43f273bd490ea07`.  
**Phase 02 candidate:** `phase02/registry-terminalization-proof-integrity-20261216`; exact final SHA and its CI are recorded in the PR check context and final Phase 02 report after the last documentation commit.

## 1. Historical baseline runs (not transferable to later SHAs)

| Repository | Exact SHA | Workflow | Run ID | Result |
|---|---|---|---:|---|
| Chat-gpt PR #706 | `d2475e6d2bc2573cf324f2d2c43f273bd490ea07` | Cloud Engineering Connector CI | 49670713213 | SUCCESS |
| Chat-gpt PR #706 | same | Full History Secret Scan | 49670713281 | SUCCESS |
| Master_Brain PR #52 | `d8a823a852fd66ba23a1e9203ec1256aab55b44e` | Cross-Repository Conformance Gate | 49773842736 | FAILURE: missing/empty CROSS_REPO_READ_TOKEN |
| Master_Brain PR #52 | same | Runtime Build and Contract CI | 49773842785 | SUCCESS |
| Chat-gpt PR #683 | `8440c484f0e7f3ed599561228c6209e50be4477d` | Cloud Engineering Connector CI | 49663726906 | SUCCESS |
| Chat-gpt PR #683 | same | Full History Secret Scan | 49663726819 | SUCCESS |
| Chat-gpt PR #683 | same | Gitleaks Allowlist Integrity | 49663726936 | SUCCESS |
| MCP Hub PR #76 | `3bfbaff21089b09aa425736c17c3e37ad5b5610d` | Master Brain MCP Hub CI | 49664210273 | SUCCESS |
| Security Engine PR #30 | `890af421d10d6ea9a3e3f466c2e3919caf1a9438` | MBREG1 Cross-Language Parity | 49771641957 | SUCCESS |
| Security Engine PR #30 | same | Security Engine CI | 49771641992 | SUCCESS |

## 2. Test totals on PR #706 SHA only

- Node test runner: 333 passed, 0 failed.
- Cloudflare/Vitest: 47 files, 475 passed, 0 failed.
- Platform Admission Signer: 10 passed, 0 failed.
- Platform Admission Scheduler: 10 passed, 0 failed.
- Total reported tests: 828 passed, 0 failed.
- Staging smoke: SKIPPED.
- Full-history scan: 9,705 commits scanned; no leaks reported.
- Allowlist necessity: UNKNOWN / NOT RUN.

## 3. Evidence validity rule

The above runs do not certify the Phase 02 branch. Any change to candidate SHA invalidates previous exact-head claims. Final candidate status is whatever GitHub Actions reports for the final Phase 02 head; no pass is inferred from predecessor commits.
