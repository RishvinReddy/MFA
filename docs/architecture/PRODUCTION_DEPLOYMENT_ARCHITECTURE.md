# BioShield MFA — Production Deployment Architecture

**Branch:** `security/p0-remediation`  
**Deployment Files:** [docker-compose.prod.yml](file:///c:/Users/EikoMotsu/OneDrive/Documents/Desktop/bioshield-mfa-18-sep/bioshield-mfa-2025%20v9%2031%20july/docker-compose.prod.yml), [backend/Dockerfile](file:///c:/Users/EikoMotsu/OneDrive/Documents/Desktop/bioshield-mfa-18-sep/bioshield-mfa-2025%20v9%2031%20july/backend/Dockerfile), [frontend/Dockerfile](file:///c:/Users/EikoMotsu/OneDrive/Documents/Desktop/bioshield-mfa-18-sep/bioshield-mfa-2025%20v9%2031%20july/frontend/Dockerfile), [frontend/nginx.conf](file:///c:/Users/EikoMotsu/OneDrive/Documents/Desktop/bioshield-mfa-18-sep/bioshield-mfa-2025%20v9%2031%20july/frontend/nginx.conf)

---

## 1. Network Segmentation & Zero Public Exposure of Internal Services

```
[External TLS Terminator / Reverse Proxy (443 HTTPS)]
        │  (Strict TLS 1.2/1.3, HSTS, Origin/RP = production domain)
        ▼
[Frontend Nginx Container (:8081) — `bioshield_edge`]
        │  (/api/* proxied only over private bridge)
        ▼
[Express Auth & Policy Backend (:8080) — `bioshield_internal` ONLY]
   ├── Authoritative DB Volume (`bioshield_db_data` SQLite / Managed PostgreSQL)
   ├── Redis (:6379, `--requirepass`, `internal: true`) — distributed rate limits/cache
   ├── Python Biometric Engine (:5000, `internal: true`, `x-biometric-api-key`)
   └── Local Ollama LLM (:11434, private host/network only, if enabled)
```

- **Strict Isolation Rules:**
  - `biometric-service` (`5000`), `redis` (`6379`), database files, and Ollama (`11434`) have **zero public port bindings** in [docker-compose.prod.yml](file:///c:/Users/EikoMotsu/OneDrive/Documents/Desktop/bioshield-mfa-18-sep/bioshield-mfa-2025%20v9%2031%20july/docker-compose.prod.yml); they reside exclusively on `bioshield_internal` (`internal: true`).
  - `biometric-service` refuses inference without a configured `BIOMETRIC_API_KEY` (`503`) and verifies callers via constant-time `secrets.compare_digest`.
  - No localhost development origins (`http://localhost:3000`, `http://localhost:5173`) are allowed in production `CORS_ORIGINS` or `WEBAUTHN_ORIGIN`.

---

## 2. Container Hardening, Health Checks & Resource Governance

| Service | Base Image & User | Filesystem & Privilege Hardening | Health Probe | Resource Limits |
| :--- | :--- | :--- | :--- | :--- |
| `frontend` | `nginx:1.27-alpine`, `USER nginx` | `read_only: true`, `tmpfs: /tmp`, `no-new-privileges:true`, `server_tokens off` | `GET 127.0.0.1:8081/` | `1.0 CPU`, `512M` |
| `backend` | `node:20-alpine` (multi-stage `npm ci --omit=dev`), `USER bioshield` | `no-new-privileges:true`, scoped `uploads/` cleanup | `GET 127.0.0.1:8080/ready` | `2.0 CPU`, `1G` |
| `biometric-service` | `python:3.10-slim`, `USER bioshield` (`UID 10001`) | `no-new-privileges:true`, `NO_ALBUMENTATIONS_UPDATE=1`, `HF_HUB_DISABLE_TELEMETRY=1` | `GET 127.0.0.1:5000/live` (`start_period: 45s`) | `4.0 CPU`, `4G` |
| `redis` | `redis:7-alpine` | `--requirepass`, `--appendonly yes`, `no-new-privileges:true` | `redis-cli ping` | `0.5 CPU`, `256M` |

---

## 3. Secret Management & Authoritative State Placement

- **Secrets:** Never committed to Git or bundled into frontend assets (`vite build`). Supplied via orchestrator secret manager / sealed `.env` populated from [backend/.env.example](file:///c:/Users/EikoMotsu/OneDrive/Documents/Desktop/bioshield-mfa-18-sep/bioshield-mfa-2025%20v9%2031%20july/backend/.env.example). Unique cryptographic 64-hex secrets are required per environment for `JWT_SECRET`, `REFRESH_SECRET`, `MASTER_KEY_HEX`, `BIOMETRIC_KEY`, `BIOMETRIC_API_KEY`, and one-time `ADMIN_BOOTSTRAP_TOKEN`.
- **State Placement:**
  - **Authoritative Relational DB (SQLite WAL / PostgreSQL):** Users, `AuthSession`, `RefreshToken`, `TotpSecret`, `WebAuthnCredential`, `RecoveryCode`, `EmailOtpChallenge`, `LivenessChallenge`, `BiometricProfile`, `BiometricConsent`, `SystemBootstrap`, `AuditLog`.
  - **Redis:** Cross-worker rate-limit counters (`RedisStore`) and ephemeral cache only. Redis outages automatically fall back to in-process `MemoryStore` inside `ResilientRateLimitStore` (`backend/src/middleware.ts`) — **never** bypassing rate limits or weakening auth.
  - **Process Memory:** Fallback `MemoryStore` rate-limit counters and non-PII `MetricsService` counters (`uptimeSeconds`, request/error counts, `rateLimitFallbackHits`).

---

## 4. Graceful Shutdown & Lifecycle

On `SIGTERM` / `SIGINT`, [backend/src/index.ts](file:///c:/Users/EikoMotsu/OneDrive/Documents/Desktop/bioshield-mfa-18-sep/bioshield-mfa-2025%20v9%2031%20july/backend/src/index.ts) clears the hourly session-cleanup interval, shuts down `loginLimiterStore` and `apiLimiterStore`, closes Redis via `cacheService.close()`, disconnects Prisma via `prisma.$disconnect()`, and drains active HTTP connections before exiting `0`.
