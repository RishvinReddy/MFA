-- Step 2 of TOTP encryption migration: drop plaintext TotpSecret.secret and User.mfaSecretEnc
-- Safety: NOT NULL constraint on secretCiphertext aborts if plaintext records were not migrated first.
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;

CREATE TABLE "new_TotpSecret" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "secretCiphertext" TEXT NOT NULL,
    "keyVersion" INTEGER NOT NULL DEFAULT 1,
    CONSTRAINT "TotpSecret_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_TotpSecret" ("id", "userId", "secretCiphertext", "keyVersion")
SELECT "id", "userId", "secretCiphertext", "keyVersion" FROM "TotpSecret";
DROP TABLE "TotpSecret";
ALTER TABLE "new_TotpSecret" RENAME TO "TotpSecret";
CREATE UNIQUE INDEX "TotpSecret_userId_key" ON "TotpSecret"("userId");

CREATE TABLE "new_User" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "email" TEXT NOT NULL,
    "fullName" TEXT,
    "passwordHash" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'USER',
    "emailVerified" BOOLEAN NOT NULL DEFAULT false,
    "mfaEnabled" BOOLEAN NOT NULL DEFAULT true,
    "status" TEXT NOT NULL DEFAULT 'ENROLLMENT_REQUIRED',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "failedAttempts" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" DATETIME,
    "currentChallenge" TEXT,
    "biometricAttempts" INTEGER NOT NULL DEFAULT 0,
    "biometricLockedUntil" DATETIME
);
INSERT INTO "new_User" (
    "id", "email", "fullName", "passwordHash", "role", "emailVerified", "mfaEnabled",
    "status", "createdAt", "updatedAt", "failedAttempts", "lockedUntil",
    "currentChallenge", "biometricAttempts", "biometricLockedUntil"
)
SELECT
    "id", "email", "fullName", "passwordHash", "role", "emailVerified", "mfaEnabled",
    "status", "createdAt", "updatedAt", "failedAttempts", "lockedUntil",
    "currentChallenge", "biometricAttempts", "biometricLockedUntil"
FROM "User";
DROP TABLE "User";
ALTER TABLE "new_User" RENAME TO "User";
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
