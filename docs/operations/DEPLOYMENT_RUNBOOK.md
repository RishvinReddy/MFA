# BioShield MFA — Production Deployment Runbook

**Branch:** `security/p0-remediation`  
**CI Gate:** [.github/workflows/ci.yml](file:///c:/Users/EikoMotsu/OneDrive/Documents/Desktop/bioshield-mfa-18-sep/bioshield-mfa-2025%20v9%2031%20july/.github/workflows/ci.yml)

---

## 1. Pre-Deployment Checklist

1. **Confirm CI Gate Green:** All jobs in `.github/workflows/ci.yml` pass (`backend-build-and-security-tests`, `frontend-build-and-secret-scan`, `python-biometric-checks`). Note: never auto-deploy from unreviewed branches.
2. **Generate Environment Secrets:** Populate production `.env` from [backend/.env.example](file:///c:/Users/EikoMotsu/OneDrive/Documents/Desktop/bioshield-mfa-18-sep/bioshield-mfa-2025%20v9%2031%20july/backend/.env.example) using cryptographically random 64-hex keys (`JWT_SECRET`, `REFRESH_SECRET`, `MASTER_KEY_HEX`, `BIOMETRIC_KEY`, `BIOMETRIC_API_KEY`, `ADMIN_BOOTSTRAP_TOKEN`) plus `REDIS_PASSWORD`.
3. **Configure Production Origins & WebAuthn RP:** Set `CORS_ORIGINS`, `WEBAUTHN_RP_ID`, and `WEBAUTHN_ORIGIN` strictly to your HTTPS origin (`https://auth.example.com`). Never include localhost development ports.
4. **Verify Backup Before Migration:** Run online DB backup (`DISASTER_RECOVERY.md` Section 2) before executing any Prisma migration.

---

## 2. Deployment Steps

1. **Apply Database Migrations:**
   ```powershell
   cd backend
   npx prisma migrate deploy
   npx prisma migrate status
   ```
2. **Build & Start Production Containers:**
   ```powershell
   docker compose -f docker-compose.prod.yml build
   docker compose -f docker-compose.prod.yml up -d
   ```
3. **One-Time Primary Admin Bootstrap (First Deploy Only):**
   Submit `POST https://<host>/api/auth/bootstrap-admin` with `ADMIN_BOOTSTRAP_TOKEN`, immediately complete TOTP + biometric + passkey enrollment, and remove `ADMIN_BOOTSTRAP_TOKEN` from runtime env after `SystemBootstrap` locks.
4. **Post-Deploy Verification:**
   - Public TLS frontend responds `200`.
   - Internal `backend` `/live` = `200`, `/ready` = `200` (`database: "ready"`, `redis: "ready"`, `biometricEngine: "ready"`).
   - Confirm port `5000` (`biometric-service`) and `6379` (`redis`) are **not** reachable from external interfaces.
   - Verify authenticated admin `GET /api/admin/system-health` and `GET /api/admin/metrics` return `200`.

---

## 3. Rollback Procedure

1. Take an emergency DB snapshot before rolling back.
2. Revert container tags to previous verified commit SHA and restart with matching env/key versions.
3. If a migration must be reversed, restore the pre-deploy verified DB backup (`DISASTER_RECOVERY.md` Section 3) rather than running ad-hoc schema drops.
