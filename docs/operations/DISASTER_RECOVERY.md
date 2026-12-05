# BioShield MFA — Database Integrity & Disaster Recovery Procedure

**Branch:** `security/p0-remediation`  
**Schema & Migrations:** `backend/prisma/schema.prisma`, `backend/prisma/migrations/` (8 migrations through `20261204000006_checkpoint4_biometric_hardening`)

---

## 1. Schema Integrity & Concurrency Controls

- **Foreign Keys & Cascades:** Cascading deletion (`onDelete: Cascade`) enforced on user-owned lifecycle tables (`RefreshToken`, `RecoveryCode`, `EmailOtpChallenge`, `TrustedDevice`, `BiometricConsent`, `WebAuthnCredential`, `WebAuthnChallenge`) across Checkpoint 3/4 migrations.
- **Unique Constraints & Indexes:** Enforced on `User.email`, `RefreshToken.tokenHash`, `TotpSecret.userId`, `WebAuthnCredential.credentialId`, `WebAuthnChallenge.challenge`, `LivenessChallenge.nonce`, `RecoveryCode(userId, codeHash)`, and `SystemBootstrap.primaryAdminId`.
- **Transaction & OCC Boundaries:** Refresh-token rotation uses single atomic `updateMany` claims inside `prisma.$transaction` (`usedAt: null`, `revokedAt: null`); adaptive session transitions use optimistic concurrency control (`updatedAt` OCC); recovery-code and Email-OTP verification perform atomic single-use updates; biometric erasure (`DELETE /api/biometric/profile`) executes inside one ACID transaction followed by full session revocation.

---

## 2. Online Backup Procedure (Zero Silent Corruption)

For SQLite deployments (or `pg_dump --format=custom` when running PostgreSQL in clustered production):

1. **Snapshot consistently using SQLite `.backup` API (never raw `cp` during writes):**
   ```powershell
   sqlite3 backend/prisma/bioshield.db ".backup backups/bioshield-$(Get-Date -Format yyyyMMdd-HHmmss).db"
   ```
2. **Generate integrity checksum and encrypt offsite:**
   ```powershell
   Get-FileHash backups/bioshield-*.db -Algorithm SHA256
   ```
3. **Retain matching key material:** Record the active `MASTER_KEY_HEX` and `BIOMETRIC_KEY` versions in your KMS/vault alongside the snapshot. Without `MASTER_KEY_HEX` and `BIOMETRIC_KEY`, existing `TotpSecret.secretCiphertext` and `BiometricProfile` templates cannot be decrypted.

---

## 3. Restore & Pre-P0 Upgrade Recovery Procedure

### A. Restoring a Current Checkpoint 4/5 Backup
1. Stop `backend` (`SIGTERM` / `docker compose stop backend`).
2. Verify backup SHA-256 checksum and schema status on a **copy** first:
   ```powershell
   $env:DATABASE_URL="file:/path/to/restore_verify.db"
   npx prisma migrate status
   npx prisma migrate deploy
   ```
3. Atomically swap verified copy into `DATABASE_URL` and start `backend`, verifying `GET /ready` returns `200` and `GET /api/admin/system-health` shows `database: "CONNECTED"`.

### B. Upgrading a Pre-P0 Database Backup (Legacy Plaintext TOTP)
Pre-P0 backups cannot skip straight past `20261204000002_drop_plaintext_totp` without first running the intermediate AES-256-GCM encryption script:
1. Work on a verified backup copy first (never destructive on live DB).
2. Follow [DB_MIGRATION_UPGRADE_PROCEDURE.md](file:///c:/Users/EikoMotsu/OneDrive/Documents/Desktop/bioshield-mfa-18-sep/bioshield-mfa-2025%20v9%2031%20july/docs/engineering/DB_MIGRATION_UPGRADE_PROCEDURE.md):
   - Apply up to `20261204000001_p0_security_and_totp_prep`.
   - Run `npx ts-node scripts/migrate-totp-secrets.ts` (encrypts `TotpSecret.secret` -> `secretCiphertext` and verifies decryption).
   - Run `npx prisma migrate deploy` through `20261204000006_checkpoint4_biometric_hardening`.

---

## 4. Redis & Biometric Service Recovery

- **Redis Outage:** Backend remains operational on SQLite/PostgreSQL authoritative state while `ResilientRateLimitStore` switches seamlessly to per-process `MemoryStore` (`metrics.rateLimitFallbackHits` increments). Once Redis recovers and passes `PING`, rate limiting resumes distributed storage without backend restart.
- **Biometric Service Failure:** Face/Voice endpoints fail closed (`UNAVAILABLE`, session stays `CHALLENGE_REQUIRED` without granting `ACTIVE`). Re-verify `GET /ready` on port `5000` before restoring traffic.

---

## 5. Data Retention & Erasure Policy

- **Stale Terminated Sessions:** Purged automatically by backend cleanup worker when `status = 'TERMINATED'` and `updatedAt < now - 30 days`.
- **Temporary Biometric Uploads:** Unlinked deterministically in `finally` handlers; no user images/audio retained on disk.
- **User Account / Biometric Erasure:** `DELETE /api/biometric/profile` erases `BiometricProfile`, `LivenessChallenge`, withdraws `BiometricConsent`, revokes sessions, and writes immutable redacted `BIOMETRIC_DATA_DELETED` audit event.
