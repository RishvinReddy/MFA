# BioShield MFA — Dependency Security Assessment (Checkpoint 6A)

**Branch:** `security/p0-remediation`  
**Audit Date:** 2026-12-05  
**Scope:** `backend` (`bioshield-backend`), `frontend` (`bioshield-mfa`), and `biometric-service` (`requirements.txt`).

---

## 1. Summary Before vs. After Remediation

| Component | Baseline (`before`) | Post-Remediation (`after`) | Production-Only (`--omit=dev`) | Status |
| :--- | :--- | :--- | :--- | :--- |
| **Frontend** (`frontend/`) | **60 total** (5 critical, 30 high, 24 moderate, 1 low) | **0 total** (0 critical, 0 high, 0 moderate, 0 low) | **0 total** | **Clean (0 vulnerabilities)** |
| **Backend** (`backend/`) | **61 total** (5 critical, 33 high, 22 moderate, 1 low) | **24 total** (0 critical, 4 high, 19 moderate, 1 low) | **6 total** (0 critical, 4 high, 1 moderate, 1 low) | **0 Critical; Highs documented** |
| **Biometric Service** (`biometric-service/`) | `pip check` clean | `pip check` clean | N/A | **Verified clean** |

All 5 backend critical advisories (`@aws-sdk/client-kms` / `@aws-sdk/lib-dynamodb` `fast-xml-parser` chain, and `bcrypt` <6 `@mapbox/node-pre-gyp` `tar` chain) and all 5 frontend critical advisories were **eliminated**.

---

## 2. Remediations Executed & Verified

### 2.1 Frontend (`frontend/package.json`)
1. **Removed unused server-side / backend dependencies** accidentally present in the client package manifest (`@aws-sdk/client-kms`, `@google/genai`, `body-parser`, `buffer`, `crypto`, `dotenv`, `express`, `multer`, `pg`, `jest`, `ts-jest`), verified via `git grep` across `frontend/`. Re-installed `@types/jest` under `devDependencies` for test compilation.
2. **Upgraded `react-router-dom`** to `^7.x` and applied non-breaking `npm audit fix` updates.
3. **Verification:** `npm audit` = `0 vulnerabilities`, `npx tsc --noEmit` = exit `0`, `npm run build` (`vite build`) = exit `0`.

### 2.2 Backend (`backend/package.json`)
1. **Removed unused direct packages:**
   - Uninstalled `@aws-sdk/client-kms` and `@aws-sdk/lib-dynamodb` (verified 0 imports across `backend/src`, `backend/scripts`, `backend/tests`), eliminating 101 transitive packages including critical `fast-xml-parser` advisories.
   - Uninstalled `uuid` and `@types/uuid` (verified 0 imports across `backend/src`, `backend/scripts`, `backend/tests`), resolving `GHSA-w5hq-g745-h8pq` (moderate).
2. **Upgraded `bcrypt` (`^6.0.0`) & `@types/bcrypt` (`^6.0.0`):** Switched away from legacy `@mapbox/node-pre-gyp` / vulnerable `tar` chains to `node-gyp-build`.
3. **Moved `prisma` CLI (`^6.19.2`) to `devDependencies`:** Runtime production code imports `@prisma/client`; schema generation and migrations execute in CI/builder stages and pre-deploy migration steps (`DEPLOYMENT_RUNBOOK.md`).
4. **Applied non-breaking `npm audit fix` upgrades.**
5. **Verification:** `npx tsc --noEmit` = exit `0`, `npm run build` = exit `0`, regression suites (`e2e-gate.test.ts`, `security-p0.regression.test.ts`, `checkpoint3-webauthn.regression.test.ts`, `checkpoint5-infra-e2e.regression.test.ts`) = **27/27 tests passed**.

---

## 3. Remaining Advisories, Impact Classification & Approved Exceptions

No remaining vulnerabilities are blindly suppressed. Production builds carry **zero critical** vulnerabilities; remaining advisories fall into two explicit categories:

### 3.1 Production Dependency Advisories (`npm audit --omit=dev`)

| Package | Severity | Direct / Transitive | Reason Retained / Risk Assessment | Remediation / Expiry Trigger |
| :--- | :--- | :--- | :--- | :--- |
| `prisma`, `@prisma/config`, `effect`, `deepmerge-ts` | High (4) | `prisma` is peer-requested by `@prisma/client@6.19.2` | **Low runtime exploitability:** ReDoS in `effect` (`GHSA-7589-6fvf-x4pw`) and stack exhaustion in `deepmerge-ts` (`GHSA-ggr8-5vv4-36mx`) reside in Prisma 6 CLI config tooling, which is not invoked by Express HTTP handlers in runtime containers (`dist/src/index.js`). Upgrading to `prisma@7` introduces breaking driver-adapter/config changes across SQLite migrations. | Scheduled for dedicated **Prisma 7 migration task**; exception expires upon `prisma@7.x` + adapter migration. |
| `qs` (`6.14.3` under `express@4.22.1`) | Moderate (1) | Transitive (`express@4.22.1` pins `~6.14.0`) | **Low-to-moderate impact:** JSON APIs consume `express.json`; untrusted comma-array `qs.stringify` abuse paths are not exposed to unauthenticated clients. Upgrading `express` to `v5` is a breaking major rewrite. | Expires when upgrading Express `4 -> 5` (or Express 4 bumps `qs >= 6.16.1`). |
| `@simplewebauthn/server` (`9.0.3`) | Low (1) | Direct dependency | **Low impact:** `GHSA-6hxq-p678-4hr2` involves attestation certificate trust-anchor chaining; BioShield enforces `"none"` attestation / self-attestation validation in existing WebAuthn flows and verified challenge binding. Upgrading to `@simplewebauthn/server@14` is a breaking API change (`isoBase64URL`, challenge option shapes). | Scheduled when updating WebAuthn stack cleanly; regression-tested against Chrome/Windows Hello & mobile passkeys. |

### 3.2 Dev-Only Advisories (`jest` / `glob` / `minimatch` — 18 moderate)
- Present only in `devDependencies` (`jest`, `@jest/*`, `babel-jest`, `test-exclude`, `glob`, `minimatch`). Excluded completely from `npm ci --omit=dev` production Docker images (`backend/Dockerfile` runtime stage).

---

## 4. Enforced CI Security Gate (`.github/workflows/ci.yml`)

- Previously, `.github/workflows/ci.yml` ran `npm audit` with `continue-on-error: true`, masking newly introduced vulnerabilities.
- **Checkpoint 6A Gate Policy:**
  - **Frontend:** `npm audit --audit-level=high` MUST pass with zero `high` or `critical` advisories (fail-closed).
  - **Backend Production Dependencies:** Enforced via `backend/scripts/audit-gate.js` running `npm audit --omit=dev --json` — **fails CI immediately** on:
    1. Any `critical` vulnerability (`0` allowed), or
    2. Any `high` vulnerability outside the documented, scoped `prisma` v6 build-CLI peer exception (`prisma`, `@prisma/config`, `effect`, `deepmerge-ts`).
