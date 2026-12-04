import crypto from 'crypto';
import prisma from '../prisma';
import { AppError } from '../middleware';
import { generateToken, TokenPayload } from '../authUtils';
import { CryptoService } from './crypto.service';
import { ClientMetadata, ClientType } from '../utils/clientContext';

const REFRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const REFRESH_TOKEN_PATTERN = /^[A-Za-z0-9._-]{40,256}$/;

export interface IssueRefreshTokenInput {
    userId: string;
    sessionId: string;
    clientType: ClientType;
    deviceId?: string;
    deviceName?: string;
    ipAddress?: string;
    userAgent?: string;
}

export interface RotateRefreshTokenResult {
    accessToken: string;
    refreshToken: string;
    expiresAt: Date;
    sessionId: string;
    clientType: ClientType;
    user: TokenPayload;
}

export class RefreshTokenService {
    static hashToken(rawToken: string): string {
        return CryptoService.hashToken(rawToken);
    }

    static validateTokenFormat(rawToken: unknown): rawToken is string {
        return typeof rawToken === 'string' && REFRESH_TOKEN_PATTERN.test(rawToken);
    }

    static async issueInitialRefreshToken(input: IssueRefreshTokenInput): Promise<{
        rawToken: string;
        tokenHash: string;
        familyId: string;
        expiresAt: Date;
    }> {
        const rawToken = CryptoService.generateSecureToken(32); // 64-hex chars (256 bits entropy)
        const tokenHash = this.hashToken(rawToken);
        const familyId = crypto.randomUUID();
        const expiresAt = new Date(Date.now() + REFRESH_TTL_MS);

        await prisma.$transaction(async (tx) => {
            await tx.refreshToken.create({
                data: {
                    tokenHash,
                    userId: input.userId,
                    sessionId: input.sessionId,
                    familyId,
                    clientType: input.clientType,
                    deviceId: input.deviceId,
                    deviceName: input.deviceName,
                    ipAddress: input.ipAddress,
                    userAgent: input.userAgent,
                    expiresAt,
                },
            });

            await tx.authSession.update({
                where: { id: input.sessionId },
                data: {
                    refreshTokenHash: tokenHash,
                    clientType: input.clientType,
                    deviceId: input.deviceId,
                    deviceName: input.deviceName,
                    lastActivityAt: new Date(),
                },
            });

            if (input.deviceId || input.deviceName) {
                const rawFingerprint = `${input.clientType}:${input.deviceId || input.deviceName}:${input.userAgent || ''}`;
                const deviceHash = CryptoService.hashToken(rawFingerprint);
                await tx.trustedDevice.upsert({
                    where: {
                        userId_deviceHash: {
                            userId: input.userId,
                            deviceHash,
                        },
                    },
                    update: {
                        deviceName: input.deviceName || `${input.clientType} Device`,
                        userAgent: input.userAgent,
                        lastIp: input.ipAddress,
                        lastSeenAt: new Date(),
                        revokedAt: null,
                    },
                    create: {
                        userId: input.userId,
                        deviceHash,
                        deviceName: input.deviceName || `${input.clientType} Device`,
                        clientType: input.clientType,
                        userAgent: input.userAgent,
                        lastIp: input.ipAddress,
                    },
                });
            }
        });

        return { rawToken, tokenHash, familyId, expiresAt };
    }

    static async rotateRefreshToken(
        rawToken: unknown,
        metadata: ClientMetadata,
        enforceClientMatch: boolean = false
    ): Promise<RotateRefreshTokenResult> {
        if (!this.validateTokenFormat(rawToken)) {
            throw new AppError(401, 'Unauthorized: Malformed refresh token');
        }

        const presentedHash = this.hashToken(rawToken);
        const now = new Date();

        type TxOutcome =
            | { ok: true; data: RotateRefreshTokenResult }
            | { ok: false; statusCode: number; message: string; action?: string };

        const outcome = await prisma.$transaction<TxOutcome>(async (tx) => {
            const record = await tx.refreshToken.findUnique({
                where: { tokenHash: presentedHash },
                include: {
                    user: true,
                    session: true,
                },
            });

            if (!record) {
                return { ok: false, statusCode: 401, message: 'Unauthorized: Invalid refresh token' };
            }

            // Detect token reuse OR replay of a rotated/revoked token -> revoke ENTIRE family & session immediately
            if (record.usedAt !== null || record.replacedById !== null || record.revokedAt !== null) {
                await tx.refreshToken.updateMany({
                    where: { familyId: record.familyId, revokedAt: null },
                    data: { revokedAt: now, revokeReason: 'REFRESH_TOKEN_REUSE_DETECTED' },
                });

                await tx.authSession.updateMany({
                    where: { id: record.sessionId, revokedAt: null },
                    data: {
                        status: 'TERMINATED',
                        isActive: false,
                        revokedAt: now,
                        revokedReason: 'REFRESH_TOKEN_REUSE_DETECTED',
                        refreshTokenHash: null,
                    },
                });

                await tx.securityEvent.create({
                    data: {
                        userId: record.userId,
                        severity: 'HIGH',
                        description: `Refresh token reuse detected for family ${record.familyId}; family and session revoked.`,
                    },
                });

                await tx.auditLog.create({
                    data: {
                        userId: record.userId,
                        action: 'REFRESH_TOKEN_REUSE_DETECTED',
                        metadata: {
                            familyId: record.familyId,
                            sessionId: record.sessionId,
                            tokenId: record.id,
                        },
                        ipAddress: metadata.ipAddress,
                    },
                });

                return {
                    ok: false,
                    statusCode: 401,
                    message: 'Unauthorized: Refresh token reuse detected. Session family revoked.',
                    action: 'REAUTH_REQUIRED',
                };
            }

            if (record.expiresAt <= now) {
                await tx.refreshToken.updateMany({
                    where: { id: record.id, revokedAt: null },
                    data: { revokedAt: now, revokeReason: 'EXPIRED' },
                });
                return { ok: false, statusCode: 401, message: 'Unauthorized: Refresh token expired' };
            }

            if (!record.user || record.user.status !== 'ACTIVE') {
                await tx.refreshToken.updateMany({
                    where: { familyId: record.familyId, revokedAt: null },
                    data: { revokedAt: now, revokeReason: 'ACCOUNT_INACTIVE' },
                });
                return { ok: false, statusCode: 403, message: 'Forbidden: Account is not active' };
            }

            const session = record.session;
            const sessionIdleExpired =
                session?.lastActivityAt &&
                session?.idleTimeoutSeconds &&
                now.getTime() - session.lastActivityAt.getTime() > session.idleTimeoutSeconds * 1000;

            if (
                !session ||
                session.revokedAt ||
                !session.isActive ||
                session.status !== 'ACTIVE' ||
                (session.expiresAt && session.expiresAt <= now) ||
                sessionIdleExpired
            ) {
                await tx.refreshToken.updateMany({
                    where: { familyId: record.familyId, revokedAt: null },
                    data: {
                        revokedAt: now,
                        revokeReason: sessionIdleExpired ? 'SESSION_IDLE_TIMEOUT' : 'SESSION_INVALID',
                    },
                });
                if (sessionIdleExpired && session) {
                    await tx.authSession.update({
                        where: { id: session.id },
                        data: {
                            status: 'TERMINATED',
                            isActive: false,
                            revokedAt: now,
                            revokedReason: 'SESSION_IDLE_TIMEOUT',
                            refreshTokenHash: null,
                        },
                    });
                }
                return {
                    ok: false,
                    statusCode: 401,
                    message: sessionIdleExpired
                        ? 'Unauthorized: Session expired due to inactivity'
                        : 'Unauthorized: Bound session is invalid or revoked',
                };
            }

            if (enforceClientMatch && record.clientType !== metadata.clientType) {
                await tx.auditLog.create({
                    data: {
                        userId: record.userId,
                        action: 'REFRESH_CLIENT_MISMATCH',
                        metadata: {
                            expectedClientType: record.clientType,
                            presentedClientType: metadata.clientType,
                            sessionId: record.sessionId,
                        },
                        ipAddress: metadata.ipAddress,
                    },
                });
                return {
                    ok: false,
                    statusCode: 403,
                    message: 'Forbidden: Client context mismatch for refresh token',
                };
            }

            const nextRawToken = CryptoService.generateSecureToken(32);
            const nextTokenHash = this.hashToken(nextRawToken);
            const nextTokenId = crypto.randomUUID();
            const nextExpiresAt = new Date(now.getTime() + REFRESH_TTL_MS);

            // Atomic single-use claim prevents concurrent refresh race reuse
            const claimed = await tx.refreshToken.updateMany({
                where: {
                    id: record.id,
                    usedAt: null,
                    revokedAt: null,
                    replacedById: null,
                },
                data: {
                    usedAt: now,
                    replacedById: nextTokenId,
                },
            });

            if (claimed.count !== 1) {
                await tx.refreshToken.updateMany({
                    where: { familyId: record.familyId, revokedAt: null },
                    data: { revokedAt: now, revokeReason: 'CONCURRENT_REFRESH_REUSE' },
                });
                await tx.authSession.updateMany({
                    where: { id: record.sessionId, revokedAt: null },
                    data: {
                        status: 'TERMINATED',
                        isActive: false,
                        revokedAt: now,
                        revokedReason: 'CONCURRENT_REFRESH_REUSE',
                        refreshTokenHash: null,
                    },
                });
                return {
                    ok: false,
                    statusCode: 401,
                    message: 'Unauthorized: Concurrent refresh token reuse detected. Family revoked.',
                    action: 'REAUTH_REQUIRED',
                };
            }

            await tx.refreshToken.create({
                data: {
                    id: nextTokenId,
                    tokenHash: nextTokenHash,
                    userId: record.userId,
                    sessionId: record.sessionId,
                    familyId: record.familyId,
                    parentId: record.id,
                    clientType: record.clientType,
                    deviceId: metadata.deviceId || record.deviceId,
                    deviceName: metadata.deviceName || record.deviceName,
                    ipAddress: metadata.ipAddress,
                    userAgent: metadata.userAgent,
                    expiresAt: nextExpiresAt,
                },
            });

            await tx.authSession.update({
                where: { id: record.sessionId },
                data: {
                    refreshTokenHash: nextTokenHash,
                    previousRefreshTokenHash: record.tokenHash,
                    lastActivityAt: now,
                },
            });

            const authTimeSeconds = Math.floor(
                (session.lastAuthenticatedAt || session.createdAt).getTime() / 1000
            );
            const tokenPayload: TokenPayload = {
                id: record.user.id,
                userId: record.user.id,
                email: record.user.email,
                role: record.user.role,
                sessionId: record.sessionId,
                assuranceLevel: 'MULTIFACTOR',
                authTime: authTimeSeconds,
            };

            const accessToken = generateToken(tokenPayload);

            await tx.auditLog.create({
                data: {
                    userId: record.userId,
                    action: 'REFRESH_TOKEN_ROTATED',
                    metadata: {
                        sessionId: record.sessionId,
                        familyId: record.familyId,
                        clientType: record.clientType,
                    },
                    ipAddress: metadata.ipAddress,
                },
            });

            return {
                ok: true,
                data: {
                    accessToken,
                    refreshToken: nextRawToken,
                    expiresAt: nextExpiresAt,
                    sessionId: record.sessionId,
                    clientType: record.clientType as ClientType,
                    user: tokenPayload,
                },
            };
        });

        if (!outcome.ok) {
            throw new AppError(outcome.statusCode, outcome.message, outcome.action);
        }

        return outcome.data;
    }

    static async revokeSession(sessionId: string, reason: string = 'LOGOUT'): Promise<void> {
        const now = new Date();
        await prisma.$transaction(async (tx) => {
            await tx.authSession.updateMany({
                where: { id: sessionId, revokedAt: null },
                data: {
                    status: 'TERMINATED',
                    isActive: false,
                    revokedAt: now,
                    revokedReason: reason,
                    refreshTokenHash: null,
                },
            });
            await tx.refreshToken.updateMany({
                where: { sessionId, revokedAt: null },
                data: {
                    revokedAt: now,
                    revokeReason: reason,
                },
            });
        });
    }

    static async revokeAllUserSessions(
        userId: string,
        excludeSessionId?: string,
        reason: string = 'LOGOUT_ALL'
    ): Promise<number> {
        const now = new Date();
        return await prisma.$transaction(async (tx) => {
            const sessionWhere: any = {
                userId,
                revokedAt: null,
                status: { not: 'TERMINATED' },
            };
            const tokenWhere: any = {
                userId,
                revokedAt: null,
            };
            if (excludeSessionId) {
                sessionWhere.id = { not: excludeSessionId };
                tokenWhere.sessionId = { not: excludeSessionId };
            }

            const sessionRes = await tx.authSession.updateMany({
                where: sessionWhere,
                data: {
                    status: 'TERMINATED',
                    isActive: false,
                    revokedAt: now,
                    revokedReason: reason,
                    refreshTokenHash: null,
                },
            });

            await tx.refreshToken.updateMany({
                where: tokenWhere,
                data: {
                    revokedAt: now,
                    revokeReason: reason,
                },
            });

            return sessionRes.count;
        });
    }
}
