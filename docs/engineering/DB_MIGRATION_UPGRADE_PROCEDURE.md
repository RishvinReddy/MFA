# BioShield MFA — Pre-P0 to Checkpoint 4 Database Upgrade Procedure

**Addresses Checkpoint 3 Open Item #1:** Verified upgrade path for databases originating prior to Checkpoint 2 P0 encryption migration (`bioshield.db.bak` pre-`20261204000001`).

---

## 1. Why an Intermediate Script Is Required

Prior to Checkpoint 2 (`2c2960d`), `TotpSecret` stored plaintext Base32 secrets in `TotpSecret.secret`. Checkpoint 2 deliberately split the upgrade into two forward-only migrations plus an authenticated AES-256-GCM encryption script:

1. `20261204000001_p0_security_and_totp_prep`: Creates `SystemBootstrap` singleton, adds nullable `AuthSession` lifecycle fields, and adds nullable `TotpSecret.secretCiphertext`.
2. **`scripts/migrate-totp-secrets.ts`**: Decrypts/reads legacy `TotpSecret.secret`, encrypts with `MASTER_KEY_HEX` via `CryptoService.encryptTotpSecret(..., 1)` (`v2:gcm:1:...`), verifies round-trip decryption, and backfills `TotpSecret.secretCiphertext`.
3. `20261204000002_drop_plaintext_totp`: Rebuilds `TotpSecret` making `secretCiphertext NOT NULL` and removing plaintext `secret`.

Running `npx prisma migrate deploy` directly across all migrations on an **unmigrated pre-P0 database** skips step 2 and fails with `NOT NULL constraint failed: new_TotpSecret.secretCiphertext` (protecting existing users from silently losing TOTP records!).

---

## 2. Step-by-Step Production Upgrade Runbook

### Prerequisites
- Backup the SQLite file before touching anything.
- Ensure `backend/.env` defines valid 64-hex `MASTER_KEY_HEX`, `BIOMETRIC_KEY`, `JWT_SECRET`, and `REFRESH_SECRET`.

### Commands (from `backend/`)

```powershell
# 1. Create a verified backup copy first
Copy-Item prisma/bioshield.db prisma/bioshield.db.pre_upgrade_bak -Force

# 2. If upgrading a pre-P0 database, temporarily run migration 000001 ONLY, encrypt TOTP rows, then complete remaining migrations:
#    Check current migration state first:
npx prisma migrate status

# Option A: Already at P0 (20261204000002) or Checkpoint 3 (20261204000005)
npx prisma migrate deploy
npx prisma generate

# Option B: Pre-P0 snapshot (prior to 20261204000001_p0_security_and_totp_prep)
#   Step B1: Apply 000001 SQL cleanly using prisma db execute & mark resolved, OR isolate step:
npx prisma db execute --file prisma/migrations/20261204000001_p0_security_and_totp_prep/migration.sql --schema prisma/schema.prisma
npx prisma migrate resolve --applied 20261204000001_p0_security_and_totp_prep

#   Step B2: Run authenticated TOTP AES-256-GCM migration & round-trip verification script
npx ts-node scripts/migrate-totp-secrets.ts

#   Step B3: Deploy 000002..000006 cleanly (drops plaintext TOTP column and adds Checkpoint 3 & 4 tables)
npx prisma migrate deploy
npx prisma generate
npx prisma migrate status
```

---

## 3. Clean vs. Upgraded Database Notes

- **Fresh Databases (`test_cp4_clean.db`):** Because a clean database has 0 `TotpSecret` rows, `npx prisma migrate deploy` applies all 8 migrations (`20260715081813_init` through `20261204000006_checkpoint4_biometric_hardening`) in a single command without needing Step B2.
- **Data Integrity Guarantee:** Existing `User`, encrypted `TotpSecret`, and `AuthSession` records are preserved across all migrations via SQLite table swaps.
