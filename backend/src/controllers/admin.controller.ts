import { Request, Response, NextFunction } from 'express';
import { logger } from '../utils/logger';
import prisma from '../prisma';
import { logEvent } from '../services/audit.service';
import { CryptoService } from '../services/crypto.service';
import { cacheService } from '../services/cache.service';
import { BiometricService } from '../services/biometric.service';
import { metricsService } from '../services/metrics.service';

export const getOverview = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const totalUsers = await prisma.user.count();
        const activeSessions = await prisma.authSession.count({
            where: { status: 'ACTIVE' }
        });
        const disabledAccounts = await prisma.user.count({
            where: { status: 'DISABLED' }
        });
        const highRiskEvents = await prisma.authSession.count({
            where: { riskLevel: { in: ['HIGH', 'CRITICAL'] } }
        });
        const unresolvedSecurityEvents = await prisma.securityEvent.count({
            where: { resolved: false }
        });

        res.json({
            totalUsers,
            activeSessions,
            disabledAccounts,
            highRiskEvents,
            unresolvedSecurityEvents
        });
    } catch (err) {
        next(err);
    }
};

export const getStats = getOverview;

export const getUsers = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const users = await prisma.user.findMany({
            select: {
                id: true,
                email: true,
                role: true,
                status: true,
                mfaEnabled: true,
                createdAt: true,
                totpSecret: { select: { id: true } },
                enrollmentState: {
                    select: {
                        faceEnrolled: true,
                        voiceEnrolled: true,
                        recoveryConfigured: true,
                    },
                },
            }
        });

        const formattedUsers = users.map((u: any) => ({
            id: u.id,
            email: u.email,
            role: u.role,
            status: u.status,
            createdAt: u.createdAt,
            isActive: u.status === 'ACTIVE',
            mfaEnabled: Boolean(u.mfaEnabled && u.totpSecret),
            enrollmentState: u.enrollmentState,
        }));

        res.json({ success: true, data: formattedUsers });
    } catch (err) {
        next(err);
    }
};

export const createUser = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { email, role, fullName, firstName, lastName, password } = req.body;
        if (!email || typeof email !== 'string') {
            return res.status(400).json({ success: false, message: 'Valid email is required' });
        }
        const normalizedEmail = email.trim().toLowerCase();
        const requestedRole = role || 'USER';
        const actorRole = req.user?.role;
        const adminId = req.user?.id || 'admin_system';

        if (!['USER', 'ADMIN', 'PRIMARY_ADMIN'].includes(requestedRole)) {
            return res.status(400).json({ success: false, message: 'Invalid role specified' });
        }
        if (requestedRole === 'PRIMARY_ADMIN') {
            return res.status(403).json({ success: false, message: 'Forbidden: PRIMARY_ADMIN cannot be created via admin user provisioning' });
        }
        if (requestedRole === 'ADMIN' && actorRole !== 'PRIMARY_ADMIN') {
            return res.status(403).json({ success: false, message: 'Forbidden: Only PRIMARY_ADMIN can create ADMIN accounts' });
        }

        const resolvedFullName =
            fullName?.trim() ||
            [firstName?.trim(), lastName?.trim()].filter(Boolean).join(' ') ||
            undefined;

        const passwordToHash = password || CryptoService.generateSecureToken(24);
        const passwordHash = await CryptoService.hashPassword(passwordToHash);

        const rawToken = CryptoService.generateSecureToken(32);
        const tokenHash = CryptoService.hashToken(rawToken);

        const user = await prisma.$transaction(async (tx) => {
            const newUser = await tx.user.create({
                data: {
                    email: normalizedEmail,
                    fullName: resolvedFullName,
                    passwordHash,
                    role: requestedRole,
                    status: 'ENROLLMENT_REQUIRED'
                },
                select: {
                    id: true,
                    email: true,
                    fullName: true,
                    role: true,
                    status: true,
                    mfaEnabled: true,
                    createdAt: true,
                }
            });

            await tx.enrollmentState.create({
                data: {
                    userId: newUser.id,
                    passwordEnrolled: Boolean(password)
                }
            });

            await tx.enrollmentToken.create({
                data: {
                    userId: newUser.id,
                    tokenHash,
                    purpose: "INITIAL_ENROLLMENT",
                    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000)
                }
            });

            return newUser;
        });

        await logEvent({
            action: requestedRole === 'ADMIN' ? 'ADMIN_CREATED_PRIVILEGED_USER' : 'ADMIN_CREATED_USER',
            userId: adminId,
            metadata: { targetUser: user.id, email: user.email, assignedRole: user.role }
        });

        res.json({
            success: true,
            data: user,
            enrollmentToken: rawToken
        });
    } catch (err) {
        next(err);
    }
};

export const getSessions = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const sessions = await prisma.authSession.findMany({
            where: { status: 'ACTIVE' },
            orderBy: { createdAt: 'desc' },
            select: {
                id: true,
                userId: true,
                status: true,
                isActive: true,
                clientType: true,
                device: true,
                deviceId: true,
                deviceName: true,
                ipAddress: true,
                userAgent: true,
                authMethod: true,
                riskLevel: true,
                trustState: true,
                lastAuthenticatedAt: true,
                lastActivityAt: true,
                expiresAt: true,
                createdAt: true,
                updatedAt: true,
                user: { select: { email: true, role: true } },
            },
        });
        res.json({ success: true, data: sessions });
    } catch (err) {
        next(err);
    }
};

async function assertCanManageTargetUser(req: Request, targetUserId: string, actionLabel: string) {
    if (!targetUserId || typeof targetUserId !== 'string') {
        return { errorStatus: 400, errorMessage: 'Valid target user ID required' };
    }
    const target = await prisma.user.findUnique({
        where: { id: targetUserId },
        select: { id: true, role: true, status: true },
    });
    if (!target) {
        return { errorStatus: 404, errorMessage: 'Target user not found' };
    }
    const actorRole = req.user?.role;
    if (target.role === 'PRIMARY_ADMIN' && actorRole !== 'PRIMARY_ADMIN') {
        return { errorStatus: 403, errorMessage: `Forbidden: Only PRIMARY_ADMIN can ${actionLabel} a Primary Administrator` };
    }
    if (target.role === 'ADMIN' && target.id !== req.user?.id && actorRole !== 'PRIMARY_ADMIN') {
        return { errorStatus: 403, errorMessage: `Forbidden: Only PRIMARY_ADMIN can ${actionLabel} another Administrator` };
    }
    return { target };
}

export const revokeSession = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id } = req.params;
        const targetSession = await prisma.authSession.findUnique({
            where: { id },
            select: { id: true, userId: true, user: { select: { role: true } } },
        });
        if (!targetSession) {
            return res.status(404).json({ success: false, message: 'Session not found' });
        }
        const actorRole = req.user?.role;
        if (targetSession.user.role === 'PRIMARY_ADMIN' && actorRole !== 'PRIMARY_ADMIN') {
            return res.status(403).json({ success: false, message: 'Forbidden: Only PRIMARY_ADMIN can revoke Primary Administrator sessions' });
        }
        if (targetSession.user.role === 'ADMIN' && targetSession.userId !== req.user?.id && actorRole !== 'PRIMARY_ADMIN') {
            return res.status(403).json({ success: false, message: 'Forbidden: Only PRIMARY_ADMIN can revoke another Administrator session' });
        }

        await prisma.authSession.update({
            where: { id },
            data: { status: 'TERMINATED', isActive: false, revokedAt: new Date(), refreshTokenHash: null }
        });
        await prisma.refreshToken.updateMany({
            where: { sessionId: id, revokedAt: null },
            data: { revokedAt: new Date(), revokeReason: 'ADMIN_REVOKED_SESSION' }
        });
        await logEvent({
            action: 'ADMIN_REVOKED_SESSION',
            userId: req.user?.id,
            metadata: { sessionId: id, targetUserId: targetSession.userId }
        });
        res.json({ success: true, message: 'Session revoked' });
    } catch (err) {
        next(err);
    }
};

export const getAuditLogs = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const logs = await prisma.auditLog.findMany({
            orderBy: { createdAt: 'desc' },
            take: 100,
            include: { user: { select: { email: true } } }
        });
        res.json({ success: true, data: logs });
    } catch (err) {
        next(err);
    }
};

export const disableUser = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id } = req.params;
        if (req.user?.id === id) {
            return res.status(403).json({ success: false, message: 'Forbidden: Administrators cannot disable their own account' });
        }
        const check = await assertCanManageTargetUser(req, id, 'modify');
        if (check.errorStatus) {
            return res.status(check.errorStatus).json({ success: false, message: check.errorMessage });
        }

        let status = 'DISABLED';
        if (req.body?.isActive !== undefined && req.body?.isActive) {
            status = 'ACTIVE';
        }

        await prisma.user.update({
            where: { id },
            data: { status: status as any }
        });

        if (status === 'DISABLED') {
            await prisma.authSession.updateMany({
                where: { userId: id, status: { in: ['ACTIVE', 'CHALLENGE_REQUIRED', 'FACE_VERIFIED', 'VOICE_VERIFIED', 'STEP_UP_REQUIRED', 'RESTRICTED'] } },
                data: { status: 'TERMINATED', isActive: false, revokedAt: new Date(), refreshTokenHash: null }
            });
            await prisma.refreshToken.deleteMany({ where: { userId: id } });
        }

        await logEvent({
            action: status === 'DISABLED' ? 'ADMIN_DISABLED_USER' : 'ADMIN_ENABLED_USER',
            userId: req.user?.id,
            metadata: { targetUser: id, status }
        });

        res.json({ success: true, message: `User ${status}` });
    } catch (err) {
        next(err);
    }
};

export const enableUser = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id } = req.params;
        const check = await assertCanManageTargetUser(req, id, 'enable');
        if (check.errorStatus) {
            return res.status(check.errorStatus).json({ success: false, message: check.errorMessage });
        }
        await prisma.user.update({
            where: { id },
            data: { status: 'ACTIVE' }
        });
        await logEvent({
            action: 'ADMIN_ENABLED_USER',
            userId: req.user?.id,
            metadata: { targetUser: id }
        });
        res.json({ success: true });
    } catch (err) {
        next(err);
    }
};

export const forceLogout = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id } = req.params;
        if (req.user?.id === id) {
            return res.status(403).json({ success: false, message: 'Forbidden: Use /api/auth/logout to end your own session' });
        }
        const check = await assertCanManageTargetUser(req, id, 'force-logout');
        if (check.errorStatus) {
            return res.status(check.errorStatus).json({ success: false, message: check.errorMessage });
        }
        await prisma.authSession.updateMany({
            where: { userId: id, status: { in: ['ACTIVE', 'CHALLENGE_REQUIRED', 'FACE_VERIFIED', 'VOICE_VERIFIED', 'STEP_UP_REQUIRED', 'RESTRICTED'] } },
            data: { status: 'TERMINATED', isActive: false, revokedAt: new Date(), refreshTokenHash: null }
        });

        await prisma.refreshToken.deleteMany({
            where: { userId: id }
        });

        await logEvent({
            action: 'ADMIN_FORCED_LOGOUT',
            userId: req.user?.id,
            metadata: { targetUser: id }
        });

        res.json({ success: true, message: "User forced out" });
    } catch (err) {
        next(err);
    }
};

export const resetMfa = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id } = req.params;
        const check = await assertCanManageTargetUser(req, id, 'reset MFA on');
        if (check.errorStatus) {
            return res.status(check.errorStatus).json({ success: false, message: check.errorMessage });
        }

        await prisma.$transaction(async (tx) => {
            if ((tx as any).totpSecret) {
                await (tx as any).totpSecret.deleteMany({ where: { userId: id } });
            }
            if ((tx as any).recoveryCode) {
                await (tx as any).recoveryCode.deleteMany({ where: { userId: id } });
            }
            await tx.user.update({
                where: { id },
                data: { mfaEnabled: false }
            });
            await tx.authSession.updateMany({
                where: { userId: id, status: { in: ['ACTIVE', 'CHALLENGE_REQUIRED', 'FACE_VERIFIED', 'VOICE_VERIFIED', 'STEP_UP_REQUIRED', 'RESTRICTED'] } },
                data: { status: 'TERMINATED', isActive: false, revokedAt: new Date(), revokedReason: 'ADMIN_RESET_MFA', refreshTokenHash: null }
            });
            await tx.refreshToken.deleteMany({ where: { userId: id } });
        });

        await logEvent({
            action: 'ADMIN_RESET_MFA',
            userId: req.user?.id,
            metadata: { targetUser: id },
            ipAddress: req.ip
        });

        res.json({ success: true, message: 'MFA credentials reset and active sessions revoked.' });
    } catch (err) {
        next(err);
    }
};

export const getSystemHealth = async (req: Request, res: Response, next: NextFunction) => {
    try {
        let dbStatus = 'DISCONNECTED';
        try {
            await prisma.$queryRaw`SELECT 1`;
            dbStatus = 'CONNECTED';
        } catch {
            dbStatus = 'ERROR';
        }

        const redisHealth = await cacheService.getHealth();

        let biometricStatus = 'UNAVAILABLE';
        try {
            const bio = await BiometricService.getHealth();
            biometricStatus = bio?.status === 'ready' ? 'READY' : (bio?.status?.toUpperCase() || 'DEGRADED');
        } catch {
            biometricStatus = 'UNAVAILABLE';
        }

        const overall = dbStatus === 'CONNECTED' && biometricStatus === 'READY'
            ? (redisHealth.status === 'CONNECTED' ? 'OPTIMAL' : 'DEGRADED_REDIS_FALLBACK')
            : (dbStatus === 'CONNECTED' ? 'DEGRADED' : 'UNHEALTHY');

        res.status(dbStatus === 'CONNECTED' ? 200 : 503).json({
            success: dbStatus === 'CONNECTED',
            data: {
                status: overall,
                database: dbStatus,
                redis: redisHealth.status,
                redisLatencyMs: redisHealth.latencyMs,
                biometricEngine: biometricStatus,
                metrics: metricsService.getSnapshot(),
            }
        });
    } catch (err) {
        next(err);
    }
};

export const getMetrics = async (req: Request, res: Response) => {
    res.json({
        success: true,
        timestamp: new Date().toISOString(),
        metrics: metricsService.getSnapshot(),
    });
};

export const getAiTelemetry = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const logs = await prisma.auditLog.findMany({
            where: { action: 'AI_SECURITY_ANALYSIS' },
            orderBy: { createdAt: 'desc' },
            take: 50,
            include: { user: { select: { email: true } } }
        });
        
        // Sanitize response DTO: Extract analysis and clean up format
        const sanitizedData = logs.map(log => ({
            id: log.id,
            timestamp: log.createdAt,
            userId: log.userId,
            userEmail: log.user?.email,
            trigger: (log.metadata as any)?.trigger,
            latencyMs: (log.metadata as any)?.latencyMs,
            analysis: (log.metadata as any)?.analysis
        }));
        
        res.json({ success: true, data: sanitizedData });
    } catch (err) {
        next(err);
    }
};
