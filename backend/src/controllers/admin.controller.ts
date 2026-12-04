import { Request, Response, NextFunction } from 'express';
import { logger } from '../utils/logger';
import { PrismaClient } from '@prisma/client';
import { logEvent } from '../services/audit.service';
import { CryptoService } from '../services/crypto.service';
import crypto from 'crypto';

const prisma = new PrismaClient();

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
            include: { user: { select: { email: true } } }
        });
        res.json({ success: true, data: sessions });
    } catch (err) {
        next(err);
    }
};

export const revokeSession = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { id } = req.params;
        await prisma.authSession.update({
            where: { id },
            data: { status: 'TERMINATED', isActive: false, revokedAt: new Date(), refreshTokenHash: null }
        });
        await logEvent({
            action: 'ADMIN_REVOKED_SESSION',
            userId: req.user?.id,
            metadata: { sessionId: id }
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

        let status = 'DISABLED';
        if (req.body.isActive !== undefined && req.body.isActive) {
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

        try {
            if ((prisma as any).totpSecret) {
                await (prisma as any).totpSecret.deleteMany({
                    where: { userId: id }
                });
            }
        } catch (e) {
            logger.warn("TotpSecret model failed to delete", e);
        }

        await prisma.user.update({
            where: { id },
            data: { mfaEnabled: false }
        });

        res.json({ success: true });
    } catch (err) {
        next(err);
    }
};

export const getSystemHealth = async (req: Request, res: Response, next: NextFunction) => {
    res.json({ success: true, data: { status: 'OPTIMAL', database: 'CONNECTED' } });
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
