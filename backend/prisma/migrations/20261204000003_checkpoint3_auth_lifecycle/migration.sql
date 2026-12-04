-- Checkpoint 3: Authentication Lifecycle Hardening Migration
-- Forward-only migration preserving all existing User, TotpSecret, and AuthSession records.

-- 1. AuthSession lifecycle, client-awareness, idle timeout, and audit metadata
ALTER TABLE "AuthSession" ADD COLUMN "authMethod" TEXT;
ALTER TABLE "AuthSession" ADD COLUMN "clientType" TEXT NOT NULL DEFAULT 'WEB';
ALTER TABLE "AuthSession" ADD COLUMN "deviceId" TEXT;
ALTER TABLE "AuthSession" ADD COLUMN "deviceName" TEXT;
ALTER TABLE "AuthSession" ADD COLUMN "lastActivityAt" DATETIME;
ALTER TABLE "AuthSession" ADD COLUMN "idleTimeoutSeconds" INTEGER NOT NULL DEFAULT 1800;
ALTER TABLE "AuthSession" ADD COLUMN "revokedReason" TEXT;

UPDATE "AuthSession"
SET "lastActivityAt" = COALESCE("lastAuthenticatedAt", "updatedAt", "createdAt")
WHERE "lastActivityAt" IS NULL;

-- 2. TotpSecret replay protection, verification timestamp, rotation and revocation tracking (SQLite table swap preserves all rows & defaults)
CREATE TABLE "new_TotpSecret" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "secretCiphertext" TEXT NOT NULL,
    "keyVersion" INTEGER NOT NULL DEFAULT 1,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "verifiedAt" DATETIME,
    "lastUsedStep" INTEGER,
    "rotatedAt" DATETIME,
    "revokedAt" DATETIME,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TotpSecret_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_TotpSecret" ("id", "userId", "secretCiphertext", "keyVersion", "verifiedAt")
SELECT
    t."id",
    t."userId",
    t."secretCiphertext",
    t."keyVersion",
    CASE WHEN u."mfaEnabled" = 1 AND u."status" = 'ACTIVE' THEN CURRENT_TIMESTAMP ELSE NULL END
FROM "TotpSecret" t
LEFT JOIN "User" u ON u."id" = t."userId";
DROP TABLE "TotpSecret";
ALTER TABLE "new_TotpSecret" RENAME TO "TotpSecret";
CREATE UNIQUE INDEX "TotpSecret_userId_key" ON "TotpSecret"("userId");

-- 3. WebAuthnCredential metadata, attestation device type, backup flags, and revocation
CREATE TABLE "new_WebAuthnCredential" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "credentialId" TEXT NOT NULL,
    "publicKey" TEXT NOT NULL,
    "counter" INTEGER NOT NULL,
    "transports" TEXT,
    "deviceName" TEXT,
    "credentialDeviceType" TEXT,
    "backedUp" BOOLEAN NOT NULL DEFAULT false,
    "aaguid" TEXT,
    "lastUsedAt" DATETIME,
    "revokedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WebAuthnCredential_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_WebAuthnCredential" ("id", "userId", "credentialId", "publicKey", "counter", "transports")
SELECT "id", "userId", "credentialId", "publicKey", "counter", "transports" FROM "WebAuthnCredential";
DROP TABLE "WebAuthnCredential";
ALTER TABLE "new_WebAuthnCredential" RENAME TO "WebAuthnCredential";
CREATE UNIQUE INDEX "WebAuthnCredential_credentialId_key" ON "WebAuthnCredential"("credentialId");
CREATE INDEX IF NOT EXISTS "WebAuthnCredential_userId_idx" ON "WebAuthnCredential"("userId");

-- 4. Upgrade RefreshToken to hashed-only, family-tracked, session-bound rotation schema
-- (Any legacy raw rows are invalidated/dropped safely; normal state has 0 rows)
DROP TABLE IF EXISTS "RefreshToken";
CREATE TABLE "RefreshToken" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tokenHash" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "familyId" TEXT NOT NULL,
    "parentId" TEXT,
    "replacedById" TEXT,
    "clientType" TEXT NOT NULL DEFAULT 'WEB',
    "deviceId" TEXT,
    "deviceName" TEXT,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "expiresAt" DATETIME NOT NULL,
    "usedAt" DATETIME,
    "revokedAt" DATETIME,
    "revokeReason" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RefreshToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "RefreshToken_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "AuthSession" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "RefreshToken_tokenHash_key" ON "RefreshToken"("tokenHash");
CREATE INDEX "RefreshToken_userId_idx" ON "RefreshToken"("userId");
CREATE INDEX "RefreshToken_sessionId_idx" ON "RefreshToken"("sessionId");
CREATE INDEX "RefreshToken_familyId_idx" ON "RefreshToken"("familyId");
CREATE INDEX "RefreshToken_expiresAt_idx" ON "RefreshToken"("expiresAt");

-- 5. WebAuthnChallenge table (atomic, single-use, Redis-independent)
CREATE TABLE "WebAuthnChallenge" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "challenge" TEXT NOT NULL,
    "ceremonyType" TEXT NOT NULL,
    "userId" TEXT,
    "sessionId" TEXT,
    "origin" TEXT,
    "rpId" TEXT,
    "expiresAt" DATETIME NOT NULL,
    "consumedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WebAuthnChallenge_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "WebAuthnChallenge_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "AuthSession" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "WebAuthnChallenge_challenge_key" ON "WebAuthnChallenge"("challenge");
CREATE INDEX "WebAuthnChallenge_userId_ceremonyType_idx" ON "WebAuthnChallenge"("userId", "ceremonyType");
CREATE INDEX "WebAuthnChallenge_sessionId_idx" ON "WebAuthnChallenge"("sessionId");
CREATE INDEX "WebAuthnChallenge_expiresAt_idx" ON "WebAuthnChallenge"("expiresAt");

-- 6. EmailOtpChallenge table (hashed OTP, attempt limiting, cooldown, Redis-independent)
CREATE TABLE "EmailOtpChallenge" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "purpose" TEXT NOT NULL,
    "recipientEmail" TEXT NOT NULL,
    "recipientHash" TEXT NOT NULL,
    "userId" TEXT,
    "sessionId" TEXT,
    "codeHash" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 3,
    "ipAddress" TEXT,
    "lastSentAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" DATETIME NOT NULL,
    "consumedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "EmailOtpChallenge_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "EmailOtpChallenge_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "AuthSession" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX "EmailOtpChallenge_recipientHash_purpose_idx" ON "EmailOtpChallenge"("recipientHash", "purpose");
CREATE INDEX "EmailOtpChallenge_recipientEmail_purpose_idx" ON "EmailOtpChallenge"("recipientEmail", "purpose");
CREATE INDEX "EmailOtpChallenge_userId_purpose_idx" ON "EmailOtpChallenge"("userId", "purpose");
CREATE INDEX "EmailOtpChallenge_sessionId_purpose_idx" ON "EmailOtpChallenge"("sessionId", "purpose");
CREATE INDEX "EmailOtpChallenge_expiresAt_idx" ON "EmailOtpChallenge"("expiresAt");

-- 7. RecoveryCode table (hashed single-use account recovery codes)
CREATE TABLE "RecoveryCode" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "usedAt" DATETIME,
    "usedIp" TEXT,
    "revokedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RecoveryCode_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "RecoveryCode_userId_codeHash_key" ON "RecoveryCode"("userId", "codeHash");
CREATE INDEX "RecoveryCode_userId_idx" ON "RecoveryCode"("userId");
CREATE INDEX "RecoveryCode_batchId_idx" ON "RecoveryCode"("batchId");

-- 8. TrustedDevice table (client-aware device inventory and revocation)
CREATE TABLE "TrustedDevice" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "deviceHash" TEXT NOT NULL,
    "deviceName" TEXT NOT NULL,
    "clientType" TEXT NOT NULL DEFAULT 'WEB',
    "userAgent" TEXT,
    "lastIp" TEXT,
    "trustedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TrustedDevice_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "TrustedDevice_userId_deviceHash_key" ON "TrustedDevice"("userId", "deviceHash");
CREATE INDEX "TrustedDevice_userId_idx" ON "TrustedDevice"("userId");
