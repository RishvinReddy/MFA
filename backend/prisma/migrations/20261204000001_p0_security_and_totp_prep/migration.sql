-- Sync LivenessChallenge table safely (exists in db-pushed environments, missing in clean migrations)
CREATE TABLE IF NOT EXISTS "LivenessChallenge" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "nonce" TEXT NOT NULL,
    "sequence" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    "isConsumed" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userId" TEXT,
    "sessionId" TEXT,
    CONSTRAINT "LivenessChallenge_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "LivenessChallenge_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "AuthSession" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "LivenessChallenge_nonce_key" ON "LivenessChallenge"("nonce");
CREATE INDEX IF NOT EXISTS "LivenessChallenge_sessionId_idx" ON "LivenessChallenge"("sessionId");
CREATE INDEX IF NOT EXISTS "LivenessChallenge_nonce_idx" ON "LivenessChallenge"("nonce");

-- Singleton Primary Admin Bootstrap Lock Table
CREATE TABLE "SystemBootstrap" (
    "id" TEXT NOT NULL PRIMARY KEY DEFAULT 'singleton',
    "primaryAdminId" TEXT NOT NULL,
    "bootstrappedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX "SystemBootstrap_primaryAdminId_key" ON "SystemBootstrap"("primaryAdminId");

-- Add session timing & revocation fields
ALTER TABLE "AuthSession" ADD COLUMN "lastAuthenticatedAt" DATETIME;
ALTER TABLE "AuthSession" ADD COLUMN "revokedAt" DATETIME;

-- Backfill expires_at for legacy ACTIVE sessions that lacked an explicit expiry
UPDATE "AuthSession"
SET "expires_at" = datetime('now', '+7 days')
WHERE "status" = 'ACTIVE' AND "isActive" = 1 AND "expires_at" IS NULL;

-- Prepare TotpSecret for authenticated AES-256-GCM storage (Step 1: additive nullable columns)
CREATE TABLE "new_TotpSecret" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "secret" TEXT,
    "secretCiphertext" TEXT,
    "keyVersion" INTEGER NOT NULL DEFAULT 1,
    CONSTRAINT "TotpSecret_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_TotpSecret" ("id", "userId", "secret") SELECT "id", "userId", "secret" FROM "TotpSecret";
DROP TABLE "TotpSecret";
ALTER TABLE "new_TotpSecret" RENAME TO "TotpSecret";
CREATE UNIQUE INDEX "TotpSecret_userId_key" ON "TotpSecret"("userId");
