-- Ensure ON DELETE CASCADE on RecoveryCode and TrustedDevice matching Prisma schema
CREATE TABLE "new_RecoveryCode" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "usedAt" DATETIME,
    "usedIp" TEXT,
    "revokedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RecoveryCode_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_RecoveryCode" ("id", "userId", "batchId", "codeHash", "usedAt", "usedIp", "revokedAt", "createdAt")
SELECT "id", "userId", "batchId", "codeHash", "usedAt", "usedIp", "revokedAt", "createdAt" FROM "RecoveryCode";
DROP TABLE "RecoveryCode";
ALTER TABLE "new_RecoveryCode" RENAME TO "RecoveryCode";
CREATE UNIQUE INDEX "RecoveryCode_userId_codeHash_key" ON "RecoveryCode"("userId", "codeHash");
CREATE INDEX "RecoveryCode_userId_idx" ON "RecoveryCode"("userId");
CREATE INDEX "RecoveryCode_batchId_idx" ON "RecoveryCode"("batchId");

CREATE TABLE "new_TrustedDevice" (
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
    CONSTRAINT "TrustedDevice_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_TrustedDevice" ("id", "userId", "deviceHash", "deviceName", "clientType", "userAgent", "lastIp", "trustedAt", "lastSeenAt", "revokedAt", "createdAt")
SELECT "id", "userId", "deviceHash", "deviceName", "clientType", "userAgent", "lastIp", "trustedAt", "lastSeenAt", "revokedAt", "createdAt" FROM "TrustedDevice";
DROP TABLE "TrustedDevice";
ALTER TABLE "new_TrustedDevice" RENAME TO "TrustedDevice";
CREATE UNIQUE INDEX "TrustedDevice_userId_deviceHash_key" ON "TrustedDevice"("userId", "deviceHash");
CREATE INDEX "TrustedDevice_userId_idx" ON "TrustedDevice"("userId");
