import crypto from 'crypto';
import prisma from '../prisma';
import { AppError } from '../middleware';
import { CryptoService } from './crypto.service';
import { RefreshTokenService } from './refreshToken.service';
import { logEvent } from './audit.service';

const RECOVERY_CODE_COUNT = 10;

export class RecoveryService {
    static normalizeCode(raw: string): string {
        return raw.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    }

    static formatCode(rawHex: string): string {
        const clean = rawHex.toUpperCase();
        return `${clean.slice(0, 4)}-${clean.slice(4, 8)}-${clean.slice(8, 12)}-${clean.slice(12, 16)}`;
    }

    static hashCode(userId: string, normalizedCode: string): string {
        return CryptoService.hashToken(`recovery:${userId}:${normalizedCode}`);
    }

    /**
     * Generates a fresh batch of 10 high-entropy (64-bit) single-use recovery codes.
     * Invalidates all prior unused recovery codes in the same transaction.
     * Plaintext codes are returned ONCE and never stored or logged.
     */
    static async generateRecoveryCodes(userId: string, ipAddress: string = 'unknown'): Promise<{
        codes: string[];
        batchId: string;
        count: number;
    }> {
        const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, status: true } });
        if (!user || user.status === 'DISABLED') {
            throw new AppError(403, 'Account unavailable');
        }

        const batchId = crypto.randomUUID();
        const now = new Date();
        const plaintextCodes: string[] = [];
        const recordsToCreate: Array<{ userId: string; batchId: string; codeHash: string }> = [];

        for (let i = 0; i < RECOVERY_CODE_COUNT; i++) {
            const rawHex = crypto.randomBytes(8).toString('hex').toUpperCase(); // 16 hex chars = 64 bits
            const formatted = this.formatCode(rawHex);
            const codeHash = this.hashCode(userId, rawHex);
            plaintextCodes.push(formatted);
            recordsToCreate.push({ userId, batchId, codeHash });
        }

        await prisma.$transaction(async (tx) => {
            await tx.recoveryCode.updateMany({
                where: { userId, usedAt: null, revokedAt: null },
                data: { revokedAt: now },
            });

            for (const rec of recordsToCreate) {
                await tx.recoveryCode.create({ data: rec });
            }

            await tx.enrollmentState.upsert({
                where: { userId },
                update: { recoveryConfigured: true },
                create: { userId, recoveryConfigured: true },
            });

            await tx.auditLog.create({
                data: {
                    userId,
                    action: 'RECOVERY_CODES_GENERATED',
                    metadata: { batchId, count: RECOVERY_CODE_COUNT },
                    ipAddress,
                },
            });
        });

        return {
            codes: plaintextCodes,
            batchId,
            count: RECOVERY_CODE_COUNT,
        };
    }

    static async getRecoveryStatus(userId: string): Promise<{
        remainingCount: number;
        totalForLatestBatch: number;
        lastGeneratedAt: Date | null;
    }> {
        const [remainingCount, latest] = await Promise.all([
            prisma.recoveryCode.count({
                where: { userId, usedAt: null, revokedAt: null },
            }),
            prisma.recoveryCode.findFirst({
                where: { userId },
                orderBy: { createdAt: 'desc' },
                select: { batchId: true, createdAt: true },
            }),
        ]);

        const totalForLatestBatch = latest
            ? await prisma.recoveryCode.count({ where: { userId, batchId: latest.batchId } })
            : 0;

        return {
            remainingCount,
            totalForLatestBatch,
            lastGeneratedAt: latest?.createdAt || null,
        };
    }

    /**
     * Consumes a single-use recovery code within an authenticated challenge session.
     * Does NOT silently grant an unrestricted session without re-enrollment:
     * revokes existing sessions/TOTP, marks account RECOVERY_REQUIRED, and issues
     * a short-lived MFA_RECOVERY enrollment token to force re-enrolling MFA.
     */
    static async consumeRecoveryCodeForReset(params: {
        userId: string;
        sessionId: string;
        code: string;
        ipAddress: string;
    }): Promise<{
        enrollmentToken: string;
        remainingCodes: number;
    }> {
        const normalized = this.normalizeCode(params.code || '');
        if (!/^[A-F0-9]{16}$/.test(normalized)) {
            throw new AppError(400, 'Invalid recovery code format');
        }

        const candidateHash = this.hashCode(params.userId, normalized);
        const now = new Date();
        const rawEnrollmentToken = CryptoService.generateSecureToken(32);
        const enrollmentTokenHash = CryptoService.hashToken(rawEnrollmentToken);

        type TxResult =
            | { ok: true; remainingCodes: number }
            | { ok: false; statusCode: number; message: string };

        const result = await prisma.$transaction<TxResult>(async (tx) => {
            const matching = await tx.recoveryCode.findFirst({
                where: {
                    userId: params.userId,
                    codeHash: candidateHash,
                },
            });

            if (!matching || matching.revokedAt !== null || matching.usedAt !== null) {
                await tx.auditLog.create({
                    data: {
                        userId: params.userId,
                        action: 'RECOVERY_CODE_FAILED',
                        metadata: { sessionId: params.sessionId, reason: 'Invalid, used, or revoked code' },
                        ipAddress: params.ipAddress,
                    },
                });
                return { ok: false, statusCode: 400, message: 'Invalid or already used recovery code' };
            }

            // Atomic single-use consumption claim
            const claimed = await tx.recoveryCode.updateMany({
                where: {
                    id: matching.id,
                    usedAt: null,
                    revokedAt: null,
                },
                data: {
                    usedAt: now,
                    usedIp: params.ipAddress,
                },
            });

            if (claimed.count !== 1) {
                return { ok: false, statusCode: 400, message: 'Recovery code already used' };
            }

            // Revoke existing TOTP authenticator so compromised/lost factor cannot be reused
            await tx.totpSecret.updateMany({
                where: { userId: params.userId },
                data: {
                    enabled: false,
                    revokedAt: now,
                    lastUsedStep: null,
                },
            });

            // Put user into explicit RECOVERY_REQUIRED state; cannot issue unrestricted ACTIVE JWT until MFA is re-enrolled
            await tx.user.update({
                where: { id: params.userId },
                data: {
                    status: 'RECOVERY_REQUIRED',
                    mfaEnabled: false,
                },
            });

            // Clean up any stale enrollment tokens and issue short-lived (15m) MFA_RECOVERY token
            await tx.enrollmentToken.deleteMany({ where: { userId: params.userId } });
            await tx.enrollmentToken.create({
                data: {
                    userId: params.userId,
                    tokenHash: enrollmentTokenHash,
                    purpose: 'MFA_RECOVERY',
                    expiresAt: new Date(now.getTime() + 15 * 60 * 1000),
                },
            });

            const remainingCodes = await tx.recoveryCode.count({
                where: { userId: params.userId, usedAt: null, revokedAt: null },
            });

            await tx.securityEvent.create({
                data: {
                    userId: params.userId,
                    severity: 'MEDIUM',
                    description: `Account recovery code consumed; MFA reset initiated (${remainingCodes} codes remaining).`,
                },
            });

            await tx.auditLog.create({
                data: {
                    userId: params.userId,
                    action: 'RECOVERY_CODE_CONSUMED',
                    metadata: {
                        sessionId: params.sessionId,
                        recoveryCodeId: matching.id,
                        remainingCodes,
                    },
                    ipAddress: params.ipAddress,
                },
            });

            return { ok: true, remainingCodes };
        });

        if (!result.ok) {
            throw new AppError(result.statusCode, result.message);
        }

        // Revoke all sessions (including challenge session & any active sessions/refresh tokens) outside or after
        await RefreshTokenService.revokeAllUserSessions(params.userId, undefined, 'ACCOUNT_RECOVERY_RESET');

        await logEvent({
            action: 'ACCOUNT_RECOVERY_SESSIONS_REVOKED',
            userId: params.userId,
            metadata: { sessionId: params.sessionId },
            ipAddress: params.ipAddress,
        });

        return {
            enrollmentToken: rawEnrollmentToken,
            remainingCodes: result.remainingCodes,
        };
    }
}
