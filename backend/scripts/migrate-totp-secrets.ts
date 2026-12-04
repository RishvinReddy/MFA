import dotenv from 'dotenv';
dotenv.config();

import prisma from '../src/prisma';
import { CryptoService } from '../src/services/crypto.service';

interface LegacyTotpRow {
    id: string;
    userId: string;
    secret: string | null;
    secretCiphertext: string | null;
}

interface LegacyUserRow {
    id: string;
    mfaSecretEnc: string | null;
}

export async function migrateTotpSecrets(targetPrisma = prisma): Promise<{
    migrated: number;
    verified: number;
    backfilledFromUser: number;
    skippedMalformedLegacy: number;
}> {
    CryptoService.validateMasterKey();
    CryptoService.validateBiometricKey();

    let migrated = 0;
    let verified = 0;
    let backfilledFromUser = 0;
    let skippedMalformedLegacy = 0;

    const totpCols = (await targetPrisma.$queryRawUnsafe(`PRAGMA table_info("TotpSecret")`)) as Array<{ name: string }>;
    const hasPlaintextTotpCol = totpCols.some((c) => c.name === 'secret');

    if (hasPlaintextTotpCol) {
        const records = (await targetPrisma.$queryRawUnsafe(
            `SELECT id, userId, secret, secretCiphertext FROM "TotpSecret"`
        )) as LegacyTotpRow[];

        for (const rec of records) {
            if (rec.secret && !rec.secretCiphertext) {
                const ciphertext = CryptoService.encryptTotpSecret(rec.secret, 1);
                await targetPrisma.$executeRawUnsafe(
                    `UPDATE "TotpSecret" SET "secretCiphertext" = ?, "keyVersion" = 1 WHERE "id" = ?`,
                    ciphertext,
                    rec.id
                );
                migrated++;
            }

            const updated = await targetPrisma.totpSecret.findUnique({ where: { id: rec.id } });
            if (!updated?.secretCiphertext) {
                throw new Error(`TOTP migration verification failed: missing secretCiphertext for record ${rec.id}`);
            }
            const decrypted = CryptoService.decryptTotpSecret(updated.secretCiphertext);
            if (rec.secret && !CryptoService.constantTimeEqual(decrypted, rec.secret)) {
                throw new Error(`TOTP migration verification failed: round-trip mismatch for record ${rec.id}`);
            }
            verified++;
        }
    } else {
        const records = await targetPrisma.totpSecret.findMany();
        for (const rec of records) {
            const decrypted = CryptoService.decryptTotpSecret(rec.secretCiphertext);
            if (!decrypted) {
                throw new Error(`TOTP verification failed: empty secret for record ${rec.id}`);
            }
            verified++;
        }
    }

    const userCols = (await targetPrisma.$queryRawUnsafe(`PRAGMA table_info("User")`)) as Array<{ name: string }>;
    const hasLegacyUserEncCol = userCols.some((c) => c.name === 'mfaSecretEnc');

    if (hasLegacyUserEncCol) {
        const usersWithLegacyEnc = (await targetPrisma.$queryRawUnsafe(
            `SELECT id, mfaSecretEnc FROM "User" WHERE "mfaSecretEnc" IS NOT NULL`
        )) as LegacyUserRow[];

        for (const user of usersWithLegacyEnc) {
            if (!user.mfaSecretEnc) continue;
            const existingTotp = await targetPrisma.totpSecret.findUnique({ where: { userId: user.id } });
            if (!existingTotp) {
                if (!user.mfaSecretEnc.startsWith('v1:gcm:') && !user.mfaSecretEnc.startsWith('v2:gcm:')) {
                    skippedMalformedLegacy++;
                    continue;
                }
                const plain = CryptoService.decryptSecret(user.mfaSecretEnc, 'biometric');
                const ciphertext = CryptoService.encryptTotpSecret(plain, 1);
                const created = await targetPrisma.totpSecret.create({
                    data: {
                        userId: user.id,
                        secretCiphertext: ciphertext,
                        keyVersion: 1,
                    },
                });
                const roundTrip = CryptoService.decryptTotpSecret(created.secretCiphertext);
                if (!CryptoService.constantTimeEqual(roundTrip, plain)) {
                    throw new Error(`TOTP backfill verification failed for user ${user.id}`);
                }
                backfilledFromUser++;
                verified++;
            }
        }

        await targetPrisma.$executeRawUnsafe(`UPDATE "User" SET "mfaSecretEnc" = NULL WHERE "mfaSecretEnc" IS NOT NULL`);
    }

    if (hasPlaintextTotpCol) {
        await targetPrisma.$executeRawUnsafe(
            `UPDATE "TotpSecret" SET "secret" = NULL WHERE "secret" IS NOT NULL AND "secretCiphertext" IS NOT NULL`
        );
    }

    return { migrated, verified, backfilledFromUser, skippedMalformedLegacy };
}

if (require.main === module) {
    migrateTotpSecrets()
        .then(async (res) => {
            console.log(
                `[TOTP Migration] Completed safely: migrated=${res.migrated}, backfilled=${res.backfilledFromUser}, verified=${res.verified}, skippedMalformedLegacy=${res.skippedMalformedLegacy}`
            );
            await prisma.$disconnect();
            process.exit(0);
        })
        .catch(async (err) => {
            console.error('[TOTP Migration] FAILED:', err.message);
            await prisma.$disconnect();
            process.exit(1);
        });
}
