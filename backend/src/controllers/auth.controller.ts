import { Request, Response, NextFunction } from 'express';
import { AuthService } from '../services/auth.service';
import { AppError } from '../middleware';
import prisma from '../prisma';
import { loginSchema } from '../validators/auth.validator';
import { logger } from '../utils/logger';
import { ChallengeService } from '../services/challenge.service';
import { BiometricService } from '../services/biometric.service';
import { CryptoService } from '../services/crypto.service';
import { RefreshTokenService } from '../services/refreshToken.service';
import { logEvent } from '../services/audit.service';
import { analyzeBehavior } from '../behavioral';
import {
    clearRefreshAuthCookies,
    extractClientMetadata,
    parseCookies,
    REFRESH_COOKIE_NAME,
    sendSessionTokens,
    verifyCsrfDoubleSubmit,
} from '../utils/clientContext';
import { cosineSimilarity } from './biometric.controller';
import { NormalizedEvidence } from '../types/evidence';
import fs from 'fs';

const authService = new AuthService();

export const register = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const result = await authService.register(req.body, req.ip || 'unknown');
        res.status(201).json({ success: true, ...result });
    } catch (err) {
        next(err);
    }
};

export const bootstrapAdmin = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const headerToken = req.headers['x-bootstrap-token'] as string | undefined;
        const { bootstrapToken: bodyToken, ...rest } = req.body || {};
        const providedToken = headerToken || bodyToken;
        const result = await authService.bootstrapPrimaryAdmin(rest, providedToken, req.ip || 'unknown');
        res.status(201).json({ success: true, ...result });
    } catch (err) {
        next(err);
    }
};

export const login = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const parsed = loginSchema.parse(req.body);
        const { email, password, behavioralMetrics, deviceFingerprint } = parsed;

        const clientMeta = extractClientMetadata(req);
        const metadata = {
            ip: clientMeta.ipAddress,
            device: deviceFingerprint || clientMeta.deviceName,
            userAgent: clientMeta.userAgent,
            clientType: clientMeta.clientType,
            deviceId: clientMeta.deviceId,
            deviceName: clientMeta.deviceName,
            typingSpeed: behavioralMetrics?.typingSpeed,
            mouseVariance: behavioralMetrics?.mouseVariance
        };

        const result = await authService.login(email, password, metadata);

        if (result.requiresEnrollment) {
            return res.json({
                success: true,
                requiresEnrollment: true,
                userId: result.userId,
                enrollmentToken: result.enrollmentToken,
                message: "Account enrollment incomplete. Please complete biometrics and MFA."
            });
        }

        res.json({
            success: true,
            requiresMfa: true,
            sessionId: result.sessionId,
            userId: result.userId,
            message: result.message
        });

    } catch (err) {
        next(err);
    }
};

export const refreshToken = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const meta = extractClientMetadata(req);
        const cookies = parseCookies(req);
        const cookieToken = cookies[REFRESH_COOKIE_NAME];

        let rawToken: string | undefined;

        if (meta.clientType === 'WEB') {
            if (!cookieToken) {
                throw new AppError(401, 'Unauthorized: Refresh cookie missing');
            }
            if (!verifyCsrfDoubleSubmit(req)) {
                throw new AppError(403, 'Forbidden: Missing or invalid CSRF token');
            }
            rawToken = cookieToken;
        } else {
            rawToken = req.body?.refreshToken || cookieToken;
            if (!rawToken) {
                throw new AppError(400, 'Refresh token required');
            }
            if (cookieToken && rawToken === cookieToken && !verifyCsrfDoubleSubmit(req)) {
                throw new AppError(403, 'Forbidden: Missing or invalid CSRF token');
            }
        }

        const rotated = await RefreshTokenService.rotateRefreshToken(rawToken, meta, true);
        return sendSessionTokens(res, rotated);
    } catch (err) {
        if (err instanceof AppError && err.statusCode === 401) {
            clearRefreshAuthCookies(res);
        }
        next(err);
    }
};

export const logout = async (req: Request, res: Response) => {
    try {
        const sessionId = req.user?.sessionId;
        if (sessionId) {
            await RefreshTokenService.revokeSession(sessionId, 'USER_LOGOUT');
            await logEvent({
                action: 'USER_LOGOUT',
                userId: req.user?.id,
                metadata: { sessionId },
                ipAddress: req.ip || 'unknown',
            });
        }
        clearRefreshAuthCookies(res);
        res.json({ success: true, message: 'Logged out successfully' });
    } catch (err: any) {
        logger.error("Logout Error:", err);
        res.status(500).json({ success: false, message: "Logout failed" });
    }
};

export const logoutAll = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user?.id;
        if (!userId) throw new AppError(401, 'Unauthorized');

        const revokedCount = await RefreshTokenService.revokeAllUserSessions(userId, undefined, 'USER_LOGOUT_ALL');
        clearRefreshAuthCookies(res);

        await logEvent({
            action: 'USER_LOGOUT_ALL',
            userId,
            metadata: { revokedSessions: revokedCount, initiatedBySessionId: req.user?.sessionId },
            ipAddress: req.ip || 'unknown',
        });

        res.json({
            success: true,
            revokedSessions: revokedCount,
            message: 'All active sessions and refresh tokens have been revoked',
        });
    } catch (err) {
        next(err);
    }
};

export const listSessions = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user?.id;
        if (!userId) throw new AppError(401, 'Unauthorized');

        const sessions = await prisma.authSession.findMany({
            where: { userId },
            orderBy: { createdAt: 'desc' },
            take: 50,
            select: {
                id: true,
                status: true,
                isActive: true,
                clientType: true,
                device: true,
                deviceId: true,
                deviceName: true,
                ipAddress: true,
                userAgent: true,
                authMethod: true,
                trustState: true,
                lastAuthenticatedAt: true,
                lastActivityAt: true,
                expiresAt: true,
                revokedAt: true,
                revokedReason: true,
                createdAt: true,
            },
        });

        res.json({
            success: true,
            currentSessionId: req.user?.sessionId,
            sessions: sessions.map((s) => ({
                ...s,
                isCurrent: s.id === req.user?.sessionId,
            })),
        });
    } catch (err) {
        next(err);
    }
};

export const revokeMySession = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user?.id;
        const { sessionId } = req.params;
        if (!userId) throw new AppError(401, 'Unauthorized');
        if (!sessionId) throw new AppError(400, 'Session ID required');

        const target = await prisma.authSession.findFirst({
            where: { id: sessionId, userId },
            select: { id: true, status: true },
        });
        if (!target) {
            throw new AppError(404, 'Session not found');
        }

        await RefreshTokenService.revokeSession(target.id, 'USER_REVOKED_SESSION');
        if (target.id === req.user?.sessionId) {
            clearRefreshAuthCookies(res);
        }

        await logEvent({
            action: 'USER_REVOKED_SESSION',
            userId,
            metadata: { targetSessionId: target.id, currentSessionId: req.user?.sessionId },
            ipAddress: req.ip || 'unknown',
        });

        res.json({ success: true, revokedSessionId: target.id, message: 'Session revoked' });
    } catch (err) {
        next(err);
    }
};

export const revokeOtherSessions = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user?.id;
        const currentSessionId = req.user?.sessionId;
        if (!userId || !currentSessionId) throw new AppError(401, 'Unauthorized');

        const revokedCount = await RefreshTokenService.revokeAllUserSessions(
            userId,
            currentSessionId,
            'USER_REVOKED_OTHER_SESSIONS'
        );

        await logEvent({
            action: 'USER_REVOKED_OTHER_SESSIONS',
            userId,
            metadata: { currentSessionId, revokedSessions: revokedCount },
            ipAddress: req.ip || 'unknown',
        });

        res.json({
            success: true,
            revokedSessions: revokedCount,
            message: 'All other active sessions have been revoked',
        });
    } catch (err) {
        next(err);
    }
};

export const listMyDevices = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user?.id;
        if (!userId) throw new AppError(401, 'Unauthorized');
        const includeRevoked = req.query.includeRevoked === 'true';

        const [devices, passkeys] = await Promise.all([
            prisma.trustedDevice.findMany({
                where: includeRevoked ? { userId } : { userId, revokedAt: null },
                orderBy: { lastSeenAt: 'desc' },
                select: {
                    id: true,
                    deviceName: true,
                    clientType: true,
                    userAgent: true,
                    lastIp: true,
                    trustedAt: true,
                    lastSeenAt: true,
                    revokedAt: true,
                },
            }),
            prisma.webAuthnCredential.findMany({
                where: includeRevoked ? { userId } : { userId, revokedAt: null },
                orderBy: { createdAt: 'desc' },
                select: {
                    id: true,
                    deviceName: true,
                    credentialDeviceType: true,
                    backedUp: true,
                    lastUsedAt: true,
                    revokedAt: true,
                    createdAt: true,
                },
            }),
        ]);

        res.json({ success: true, devices, passkeys });
    } catch (err) {
        next(err);
    }
};

export const revokeMyDevice = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user?.id;
        const { deviceId } = req.params;
        if (!userId) throw new AppError(401, 'Unauthorized');

        const device = await prisma.trustedDevice.findFirst({
            where: { id: deviceId, userId },
        });
        if (!device) {
            throw new AppError(404, 'Device not found');
        }

        const now = new Date();
        await prisma.$transaction(async (tx) => {
            await tx.trustedDevice.update({
                where: { id: device.id },
                data: { revokedAt: now },
            });

            const matchingSessions = await tx.authSession.findMany({
                where: {
                    userId,
                    revokedAt: null,
                    clientType: device.clientType,
                    OR: [
                        { deviceName: device.deviceName },
                        { userAgent: device.userAgent || undefined },
                    ],
                },
                select: { id: true },
            });

            const sessionIds = matchingSessions.map((s) => s.id);
            if (sessionIds.length > 0) {
                await tx.authSession.updateMany({
                    where: { id: { in: sessionIds } },
                    data: {
                        status: 'TERMINATED',
                        isActive: false,
                        revokedAt: now,
                        revokedReason: 'TRUSTED_DEVICE_REVOKED',
                        refreshTokenHash: null,
                    },
                });
                await tx.refreshToken.updateMany({
                    where: { sessionId: { in: sessionIds }, revokedAt: null },
                    data: { revokedAt: now, revokeReason: 'TRUSTED_DEVICE_REVOKED' },
                });
            }
        });

        await logEvent({
            action: 'TRUSTED_DEVICE_REVOKED',
            userId,
            metadata: { deviceId: device.id, deviceName: device.deviceName, clientType: device.clientType },
            ipAddress: req.ip || 'unknown',
        });

        res.json({ success: true, message: 'Device and associated sessions revoked' });
    } catch (err) {
        next(err);
    }
};

export const me = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user?.id;
        if (!userId) throw new AppError(401, 'Unauthorized');

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: {
                id: true,
                email: true,
                fullName: true,
                role: true,
                status: true,
                emailVerified: true,
                mfaEnabled: true,
                createdAt: true,
            },
        });
        if (!user) throw new AppError(404, 'User not found');

        res.json({
            success: true,
            user: {
                ...user,
                sessionId: req.user?.sessionId,
                authenticationAssuranceLevel: req.user?.authenticationAssuranceLevel,
                authenticationTimestamp: req.user?.authenticationTimestamp,
                clientType: req.authSession?.clientType || 'WEB',
                authMethod: req.authSession?.authMethod || null,
            },
        });
    } catch (err) {
        next(err);
    }
};

export const getMyAuditLogs = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = (req as any).user?.id;
        if (!userId) throw new AppError(401, 'Unauthorized');
        
        const logs = await prisma.auditLog.findMany({
            where: { userId },
            orderBy: { createdAt: 'desc' },
            take: 20
        });
        
        const timelineEvents = logs.map(log => {
            let status = 'PASSED';
            let description = log.action;
            let riskScore = (log.metadata as any)?.score || 0;
            
            if (log.action.includes('FAILED') || log.action.includes('BLOCKED') || log.action.includes('LOCKED')) {
                status = 'FAILED';
                description = (log.metadata as any)?.reason || log.action;
            } else if (log.action.includes('SUCCESS')) {
                status = 'PASSED';
                description = 'Authentication Successful';
            } else if (log.action === 'RISK_ASSESSMENT') {
                status = (log.metadata as any)?.decision === 'DENY' ? 'FAILED' : 'PASSED';
                description = 'Risk Assessment';
            } else if (log.action === 'DURESS_TRIGGERED') {
                status = 'CRITICAL';
                description = 'DURESS SIGNAL DETECTED';
                riskScore = 100;
            }

            return {
                id: log.id,
                timestamp: new Date(log.createdAt).toLocaleTimeString(),
                type: log.action,
                status,
                description,
                riskScore,
                aiExplanation: JSON.stringify(log.metadata)
            };
        });

        res.json({ success: true, timeline: timelineEvents });
    } catch (err) {
        next(err);
    }
};

export const getMyAiTelemetry = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = (req as any).user?.id;
        if (!userId) throw new AppError(401, 'Unauthorized');
        
        const logs = await prisma.auditLog.findMany({
            where: { 
                userId,
                action: 'AI_SECURITY_ANALYSIS'
            },
            orderBy: { createdAt: 'desc' },
            take: 20
        });
        
        const sanitizedData = logs.map(log => ({
            id: log.id,
            timestamp: log.createdAt,
            trigger: (log.metadata as any)?.trigger,
            latencyMs: (log.metadata as any)?.latencyMs,
            analysis: (log.metadata as any)?.analysis
        }));

        res.json({ success: true, data: sanitizedData });
    } catch (err) {
        next(err);
    }
};

export const getSessionStatus = async (req: Request, res: Response, next: NextFunction) => {
    try {
        let sessionId = req.headers['x-session-id'] as string | undefined;
        const authHeader = req.headers.authorization;
        let decodedToken: any = null;

        if (authHeader && authHeader.startsWith('Bearer ')) {
            const token = authHeader.split(' ')[1];
            const { verifyToken } = require('../authUtils');
            decodedToken = verifyToken(token);
            if (!decodedToken) {
                return res.status(401).json({ success: false, message: "Unauthorized: Invalid or expired token" });
            }
            if (decodedToken.sessionId) {
                if (sessionId && sessionId !== decodedToken.sessionId) {
                    return res.status(403).json({ success: false, message: "Forbidden: Session mismatch" });
                }
                sessionId = decodedToken.sessionId;
            }
        }

        if (!sessionId) {
            return res.status(400).json({ success: false, message: "Missing session identifier" });
        }

        const session = await prisma.authSession.findUnique({
            where: { id: sessionId },
            select: {
                id: true,
                userId: true,
                status: true,
                isActive: true,
                expiresAt: true,
                revokedAt: true,
            }
        });

        if (!session) {
            return res.status(404).json({ success: false, message: "Session not found" });
        }

        if (session.revokedAt || !session.isActive || session.status === 'TERMINATED' || (session.expiresAt && new Date() > session.expiresAt)) {
            return res.json({
                success: true,
                status: "TERMINATED",
                isActive: false
            });
        }

        const isIntermediateChallenge = ['CHALLENGE_REQUIRED', 'FACE_VERIFIED', 'VOICE_VERIFIED'].includes(session.status);
        if (!isIntermediateChallenge) {
            if (!decodedToken || session.userId !== decodedToken.id) {
                return res.status(401).json({ success: false, message: "Unauthorized: Valid Bearer token required for active session status" });
            }
        }

        res.json({
            success: true,
            status: session.status,
            isActive: session.isActive
        });
    } catch (err) {
        next(err);
    }
};

export const getEnrollmentStatus = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = (req as any).user.id;
        
        let state = await prisma.enrollmentState.findUnique({ where: { userId } });
        if (!state) {
            state = await prisma.enrollmentState.create({
                data: {
                    userId,
                    passwordEnrolled: true,
                    faceEnrolled: false,
                    voiceEnrolled: false,
                    recoveryConfigured: false
                }
            });
        }

        res.json({
            success: true,
            userId,
            passwordEnrolled: state.passwordEnrolled,
            faceEnrolled: state.faceEnrolled,
            voiceEnrolled: state.voiceEnrolled,
            recoveryConfigured: state.recoveryConfigured
        });
    } catch (error) {
        next(error);
    }
};

export const generateLivenessChallenge = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = (req as any).user?.id;
        const sessionId = (req as any).user?.sessionId; // Null if enrollment

        if (!userId && !sessionId) {
            throw new AppError(401, 'Unauthorized: Need active session or enrollment state');
        }

        const type = req.query.type as string; // 'FACE' | 'VOICE'

        let challenge: any;
        if (type === 'VOICE') {
            challenge = await ChallengeService.createVoiceChallenge(sessionId, userId);
        } else {
            challenge = await ChallengeService.createChallenge(sessionId, userId);
        }

        res.json({
            success: true,
            challengeId: challenge.challengeId,
            nonce: challenge.nonce,
            sessionId: challenge.sessionId,
            sequence: challenge.sequence, // for FACE
            phrase: challenge.phrase, // for VOICE
            issuedAt: challenge.issuedAt,
            expiresAt: challenge.expiresAt,
            consumed: challenge.consumed
        });
    } catch (error) {
        next(error);
    }
};

export const continuousVerify = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = (req as any).user?.id;
        const sessionId = (req as any).user?.sessionId || (req.headers['x-session-id'] as string);

        if (!userId || !sessionId) {
            throw new AppError(401, 'Unauthorized: Missing user context or session identifier');
        }

        // 1. Verify active session (prefer pre-touch req.authSession from requireActiveSession so updatedAt reflects prior heartbeat)
        const session = req.authSession || (await prisma.authSession.findUnique({ where: { id: sessionId } }));
        if (!session || !session.isActive || session.status === 'TERMINATED' || session.status === 'LOCKED') {
            throw new AppError(403, `Forbidden: Active session required. Current state: ${session?.status || 'TERMINATED'}`);
        }

        // 2. Read server-side receipt time independently of client timestamp
        const serverReceiptTime = new Date();
        const parseJsonField = (val: unknown) => {
            if (!val) return undefined;
            if (typeof val === 'string') {
                try { return JSON.parse(val); } catch { return undefined; }
            }
            return typeof val === 'object' ? val : undefined;
        };
        const presence = parseJsonField(req.body?.presence);
        const behavioral = parseJsonField(req.body?.behavioral);
        const consent = await prisma.biometricConsent.findUnique({ where: { userId } });

        // 3. Compute elapsed time since last updated session timestamp
        const lastUpdatedTime = session.updatedAt ? session.updatedAt.getTime() : session.createdAt.getTime();
        const elapsedSeconds = (serverReceiptTime.getTime() - lastUpdatedTime) / 1000;

        // 4. Determine risk events based on explicit grace/tolerance policy
        const riskEvents: any[] = [];

        if (elapsedSeconds >= 150) {
            riskEvents.push({
                type: 'SESSION_ANOMALY',
                severity: 85,
                timestamp: serverReceiptTime,
                description: `Heartbeat abandoned: missing for ${Math.round(elapsedSeconds)}s`
            });
        } else if (elapsedSeconds >= 75) {
            riskEvents.push({
                type: 'SESSION_ANOMALY',
                severity: 55,
                timestamp: serverReceiptTime,
                description: `Stale heartbeat: missing for ${Math.round(elapsedSeconds)}s`
            });
        } else if (elapsedSeconds >= 36) {
            riskEvents.push({
                type: 'SESSION_ANOMALY',
                severity: 35,
                timestamp: serverReceiptTime,
                description: `Delayed heartbeat: ${Math.round(elapsedSeconds)}s interval`
            });
        }

        // Only process behavioral signals when user has not withdrawn behavioral consent and metrics contain real interaction counts
        if (behavioral && (!consent || (consent.withdrawnAt === null && consent.behavioralConsent !== false))) {
            const behaviorEval = analyzeBehavior(behavioral);
            if (behaviorEval.sufficientEvidence && behaviorEval.isAnomalous && behaviorEval.riskSeverity > 0) {
                riskEvents.push({
                    type: 'SESSION_ANOMALY',
                    severity: behaviorEval.riskSeverity,
                    timestamp: serverReceiptTime,
                    description: behaviorEval.reasons.join('; '),
                });
            }
        }

        if (presence && presence.faceDetected === false) {
            riskEvents.push({
                type: 'BIOMETRIC_FAILURE',
                severity: 25,
                timestamp: serverReceiptTime,
                description: 'Face presence not detected during heartbeat'
            });
        }

        // 4.5 Process uploaded face frame if present (and camera consent not explicitly declined/withdrawn)
        const newEvidence: NormalizedEvidence[] = [];

        if (req.file) {
            if (consent && (consent.withdrawnAt !== null || consent.continuousCameraConsent === false)) {
                try { fs.unlinkSync(req.file.path); } catch { /* ignore */ }
            } else {
                let faceEvidence: NormalizedEvidence;
                try {
                    const fileCheck = BiometricService.validateUploadedFile(req.file.path, 'IMAGE');
                    if (!fileCheck.valid) {
                        faceEvidence = {
                            source: 'BiometricService',
                            category: 'HUMAN',
                            modality: 'FACE',
                            status: 'INSUFFICIENT_DATA',
                            confidence: 0,
                            quality: 0,
                            timestamp: new Date().toISOString(),
                            expiresAt: new Date(Date.now() + 60000).toISOString(),
                            isContradictory: false,
                            isSpoofed: false,
                            modelVersion: 'unknown',
                            metadata: { reason: fileCheck.reason || 'Invalid image frame' }
                        };
                    } else {
                        faceEvidence = await BiometricService.extractFace(req.file.path);

                        if (faceEvidence.status === 'PASS' && BiometricService.isValidEmbedding(faceEvidence.metadata?.rawEmbedding, 512)) {
                            const profile = await prisma.biometricProfile.findUnique({ where: { userId } });
                            if (profile && profile.faceTemplate) {
                                const storedTemplate = JSON.parse(CryptoService.decryptTemplate(profile.faceTemplate));
                                const similarity = cosineSimilarity(faceEvidence.metadata.rawEmbedding, storedTemplate);
                                const envThreshold = process.env.FACE_SIMILARITY_THRESHOLD;
                                const threshold = envThreshold ? parseFloat(envThreshold) : 0.50;

                                if (!faceEvidence.metadata) faceEvidence.metadata = {};
                                (faceEvidence.metadata as any).similarityScore = similarity;
                                (faceEvidence as any).similarityScore = similarity;
                                faceEvidence.confidence = similarity;

                                if (similarity >= threshold) {
                                    faceEvidence.status = 'PASS';
                                    faceEvidence.isContradictory = false;
                                } else {
                                    faceEvidence.status = 'FAIL';
                                    faceEvidence.isContradictory = true;
                                    faceEvidence.metadata.reason = 'Face Mismatch';
                                    faceEvidence.confidence = 0;
                                }
                            } else {
                                faceEvidence.status = 'FAIL';
                                if (!faceEvidence.metadata) faceEvidence.metadata = {};
                                faceEvidence.metadata.reason = 'No enrolled face template';
                                faceEvidence.confidence = 0;
                            }
                        }
                    }
                } catch (e: any) {
                    logger.error("Continuous auth face processing failed:", e);
                    faceEvidence = {
                        source: 'BiometricService',
                        category: 'HUMAN',
                        modality: 'FACE',
                        status: 'UNAVAILABLE',
                        confidence: 0,
                        quality: 0,
                        timestamp: new Date().toISOString(),
                        expiresAt: new Date(Date.now() + 60000).toISOString(),
                        isContradictory: false,
                        isSpoofed: false,
                        modelVersion: 'unknown',
                        metadata: { reason: e.message }
                    };
                } finally {
                    try {
                        fs.unlinkSync(req.file.path);
                    } catch (unlinkErr) {
                        logger.warn("Failed to delete continuous-verify file:", unlinkErr);
                    }
                }
                if (faceEvidence.metadata) delete faceEvidence.metadata.rawEmbedding;
                newEvidence.push(faceEvidence);
            }
        }

        if (newEvidence[0] && (newEvidence[0].status === 'INSUFFICIENT_DATA' || newEvidence[0].status === 'UNAVAILABLE')) {
            riskEvents.push({
                type: 'BIOMETRIC_FAILURE',
                severity: 25,
                timestamp: serverReceiptTime,
                description: 'Face presence not detected during frame capture'
            });
        }

        // 5. Evaluate Adaptive Auth Engine
        const { AdaptiveAuthenticationService } = require('../services/adaptiveAuth.service');
        const decision = await AdaptiveAuthenticationService.evaluateAuthenticationEvent(
            userId,
            sessionId,
            'CONTINUOUS',
            newEvidence,
            riskEvents
        );

        res.json({
            success: decision.nextSessionState === 'ACTIVE',
            sessionStatus: decision.nextSessionState,
            continuousState: decision.continuousState || 'NORMAL',
            action: decision.action,
            reason: decision.reason,
            requiredFactors: decision.requiredFactors
        });
    } catch (err) {
        next(err);
    }
};
