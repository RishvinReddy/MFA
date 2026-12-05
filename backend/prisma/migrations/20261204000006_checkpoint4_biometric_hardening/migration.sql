-- Checkpoint 4: Biometric Consent, Privacy Metadata & Continuous Auth State Machine
ALTER TABLE "AuthSession" ADD COLUMN "continuousState" TEXT NOT NULL DEFAULT 'NORMAL';

ALTER TABLE "BiometricProfile" ADD COLUMN "faceConsentAt" DATETIME;
ALTER TABLE "BiometricProfile" ADD COLUMN "voiceConsentAt" DATETIME;
ALTER TABLE "BiometricProfile" ADD COLUMN "consentVersion" TEXT;
ALTER TABLE "BiometricProfile" ADD COLUMN "updatedAt" DATETIME;

CREATE TABLE "BiometricConsent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "faceConsent" BOOLEAN NOT NULL DEFAULT false,
    "voiceConsent" BOOLEAN NOT NULL DEFAULT false,
    "behavioralConsent" BOOLEAN NOT NULL DEFAULT false,
    "continuousCameraConsent" BOOLEAN NOT NULL DEFAULT false,
    "consentVersion" TEXT NOT NULL DEFAULT '1.0',
    "consentedAt" DATETIME,
    "withdrawnAt" DATETIME,
    "ipAddress" TEXT,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BiometricConsent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "BiometricConsent_userId_key" ON "BiometricConsent"("userId");
