import { Request, Response, NextFunction } from 'express';
import rateLimit, { MemoryStore } from 'express-rate-limit';
import { verifyToken } from './authUtils';
import { logger } from './utils/logger';
import { RedisStore } from 'rate-limit-redis';
import { cacheService } from './services/cache.service';
import { metricsService } from './services/metrics.service';
import prisma from './prisma';
import { CryptoService } from './services/crypto.service';
import { AuthenticatedPrincipal } from './types/express';

// Custom Error Class
export class AppError extends Error {
    statusCode: number;
    action?: string;
    constructor(statusCode: number, message: string, action?: string) {
        super(message);
        this.statusCode = statusCode;
        this.action = action;
        if ((Error as any).captureStackTrace) {
            (Error as any).captureStackTrace(this, this.constructor);
        }
    }
}

const sendCommand = async (...args: string[]) => {
    const client = (cacheService as any).client;
    if (!client || !cacheService.isConnected) {
        throw new Error('Redis is offline');
    }
    return client.call(...args);
};

export class ResilientRateLimitStore {
    private redisStore: RedisStore;
    private fallbackStore: MemoryStore;
    private initOptions: any = null;
    private redisInitPromise: Promise<boolean> | null = null;
    private redisReady = false;
    private lastWarnAt = 0;

    constructor(prefix: string) {
        this.redisStore = new RedisStore({ sendCommand, prefix });
        this.fallbackStore = new MemoryStore();
    }

    init(options: any): void {
        this.initOptions = options;
        this.fallbackStore.init(options);
    }

    private async ensureRedisReady(): Promise<boolean> {
        if (!cacheService.isConnected || !(cacheService as any).client) {
            this.redisReady = false;
            return false;
        }
        if (this.redisReady) return true;
        if (!this.redisInitPromise && this.initOptions) {
            this.redisInitPromise = Promise.resolve(this.redisStore.init(this.initOptions))
                .then(() => {
                    this.redisReady = true;
                    return true;
                })
                .catch((err) => {
                    this.redisReady = false;
                    this.noteFallback(err);
                    return false;
                })
                .finally(() => {
                    this.redisInitPromise = null;
                });
        }
        return this.redisInitPromise ? this.redisInitPromise : false;
    }

    private noteFallback(err?: any) {
        metricsService.recordRateLimitFallback();
        const now = Date.now();
        if (now - this.lastWarnAt >= 60_000) {
            this.lastWarnAt = now;
            logger.warn('[RateLimiter] Redis unavailable; enforcing in-memory rate limit fallback', {
                reason: err?.message || 'Redis disconnected',
            });
        }
    }

    async get(key: string) {
        if (await this.ensureRedisReady()) {
            try {
                return await this.redisStore.get(key);
            } catch (err) {
                this.redisReady = false;
                this.noteFallback(err);
            }
        }
        return this.fallbackStore.get(key);
    }

    async increment(key: string) {
        if (await this.ensureRedisReady()) {
            try {
                return await this.redisStore.increment(key);
            } catch (err) {
                this.redisReady = false;
                this.noteFallback(err);
            }
        } else {
            this.noteFallback();
        }
        return this.fallbackStore.increment(key);
    }

    async decrement(key: string) {
        if (await this.ensureRedisReady()) {
            try {
                return await this.redisStore.decrement(key);
            } catch {
                this.redisReady = false;
            }
        }
        return this.fallbackStore.decrement(key);
    }

    async resetKey(key: string) {
        if (await this.ensureRedisReady()) {
            try {
                await this.redisStore.resetKey(key);
            } catch {
                this.redisReady = false;
            }
        }
        return this.fallbackStore.resetKey(key);
    }

    async resetAll() {
        return this.fallbackStore.resetAll();
    }

    shutdown() {
        if (typeof this.fallbackStore.shutdown === 'function') {
            this.fallbackStore.shutdown();
        }
    }
}

export const loginLimiterStore = new ResilientRateLimitStore(
    process.env.NODE_ENV === 'test'
        ? `bioshield:rl:test:${process.env.TEST_SUITE_ID || 'default'}:login:`
        : 'bioshield:rl:login:'
);

export const apiLimiterStore = new ResilientRateLimitStore(
    process.env.NODE_ENV === 'test'
        ? `bioshield:rl:test:${process.env.TEST_SUITE_ID || 'default'}:api:`
        : 'bioshield:rl:api:'
);

// --- RATE LIMITER (Never bypasses limits if Redis drops; falls back to MemoryStore) ---
export const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    store: loginLimiterStore as any,
    passOnStoreError: false,
    message: {
        success: false,
        error: {
            code: 429,
            message: 'Too many login attempts from this IP, please try again after 15 minutes.'
        }
    }
});

export const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 100,
    standardHeaders: true,
    legacyHeaders: false,
    store: apiLimiterStore as any,
    passOnStoreError: false,
    message: {
        success: false,
        error: {
            code: 429,
            message: 'Too many requests, please try again later.'
        }
    }
});

// --- AUTHENTICATION HELPERS ---

async function validateJwtAndSession(req: Request): Promise<{ principal: AuthenticatedPrincipal; session: any }> {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        throw new AppError(401, 'Unauthorized: Missing or invalid Bearer token');
    }

    const token = authHeader.split(' ')[1];
    const decoded = verifyToken(token);
    if (!decoded || !decoded.id || !decoded.sessionId) {
        throw new AppError(401, 'Unauthorized: Token expired or invalid');
    }

    const headerSessionId = req.headers['x-session-id'] as string | undefined;
    if (headerSessionId && headerSessionId !== decoded.sessionId) {
        throw new AppError(403, 'Forbidden: Session header mismatch');
    }

    const session = await prisma.authSession.findUnique({
        where: { id: decoded.sessionId },
        include: { user: true },
    });

    if (!session || !session.user) {
        throw new AppError(401, 'Unauthorized: Session not found');
    }

    if (session.userId !== decoded.id) {
        throw new AppError(403, 'Forbidden: Session user mismatch');
    }

    if (session.revokedAt || !session.isActive || session.status === 'TERMINATED') {
        throw new AppError(403, 'Forbidden: Session has been revoked or terminated');
    }

    const now = new Date();
    if (!session.expiresAt || session.expiresAt <= now) {
        throw new AppError(401, 'Unauthorized: Session expired');
    }

    if (
        session.lastActivityAt &&
        session.idleTimeoutSeconds &&
        now.getTime() - session.lastActivityAt.getTime() > session.idleTimeoutSeconds * 1000
    ) {
        await prisma.$transaction([
            prisma.authSession.updateMany({
                where: { id: session.id, revokedAt: null },
                data: {
                    status: 'TERMINATED',
                    isActive: false,
                    revokedAt: now,
                    revokedReason: 'SESSION_IDLE_TIMEOUT',
                    refreshTokenHash: null,
                },
            }),
            prisma.refreshToken.updateMany({
                where: { sessionId: session.id, revokedAt: null },
                data: {
                    revokedAt: now,
                    revokeReason: 'SESSION_IDLE_TIMEOUT',
                },
            }),
        ]);
        throw new AppError(401, 'Unauthorized: Session expired due to inactivity');
    }

    if (!session.lastActivityAt || now.getTime() - session.lastActivityAt.getTime() > 60 * 1000) {
        await prisma.authSession.updateMany({
            where: { id: session.id, revokedAt: null },
            data: { lastActivityAt: now },
        });
    }

    if (session.user.status !== 'ACTIVE') {
        throw new AppError(403, `Forbidden: Account is ${session.user.status}`);
    }

    const principal: AuthenticatedPrincipal = {
        id: session.user.id,
        userId: session.user.id,
        sessionId: session.id,
        email: session.user.email,
        role: session.user.role,
        authenticationAssuranceLevel: decoded.assuranceLevel || 'MULTIFACTOR',
        authenticationTimestamp: decoded.authTime || Math.floor((session.lastAuthenticatedAt || session.createdAt).getTime() / 1000),
        tokenType: 'ACCESS',
    };

    return { principal, session };
}

async function validateEnrollmentTokenHeader(req: Request): Promise<AuthenticatedPrincipal> {
    const enrollmentToken = req.headers['x-enrollment-token'] as string | undefined;
    if (!enrollmentToken) {
        throw new AppError(401, 'Unauthorized: Missing enrollment token');
    }

    const hash = CryptoService.hashToken(enrollmentToken);
    const tokenRecord = await prisma.enrollmentToken.findFirst({
        where: {
            tokenHash: hash,
            usedAt: null,
            expiresAt: { gt: new Date() },
        },
        include: { user: true },
    });

    if (!tokenRecord || !tokenRecord.user) {
        throw new AppError(403, 'Invalid or expired enrollment token');
    }

    if (tokenRecord.user.status === 'DISABLED' || tokenRecord.user.status === 'LOCKED') {
        throw new AppError(403, `Forbidden: Account is ${tokenRecord.user.status}`);
    }

    return {
        id: tokenRecord.user.id,
        userId: tokenRecord.user.id,
        sessionId: undefined,
        email: tokenRecord.user.email,
        role: tokenRecord.user.role,
        authenticationAssuranceLevel: 'NONE',
        authenticationTimestamp: Math.floor(Date.now() / 1000),
        tokenType: 'ENROLLMENT',
    };
}

async function validateChallengeSessionHeader(req: Request): Promise<{ principal: AuthenticatedPrincipal; session: any }> {
    const sessionId = req.headers['x-session-id'] as string | undefined;
    if (!sessionId) {
        throw new AppError(401, 'Unauthorized: Missing x-session-id header');
    }

    const session = await prisma.authSession.findUnique({
        where: { id: sessionId },
        include: { user: true },
    });

    if (!session || !session.user) {
        throw new AppError(401, 'Unauthorized: Invalid session ID');
    }

    if (session.revokedAt || !session.isActive || session.status === 'TERMINATED') {
        throw new AppError(403, 'Forbidden: Challenge session has been revoked');
    }

    if (session.expiresAt && session.expiresAt <= new Date()) {
        throw new AppError(401, 'Unauthorized: Challenge session expired');
    }

    if (session.user.status !== 'ACTIVE') {
        throw new AppError(403, `Forbidden: Account is ${session.user.status}`);
    }

    const allowedStates = ['CHALLENGE_REQUIRED', 'FACE_VERIFIED', 'VOICE_VERIFIED'];
    if (!allowedStates.includes(session.status)) {
        throw new AppError(403, `Forbidden: Session is not in a valid intermediate challenge state. Current state: ${session.status}`);
    }

    const principal: AuthenticatedPrincipal = {
        id: session.user.id,
        userId: session.user.id,
        sessionId: session.id,
        email: session.user.email,
        role: session.user.role,
        authenticationAssuranceLevel: 'PARTIAL',
        authenticationTimestamp: Math.floor(session.createdAt.getTime() / 1000),
        tokenType: 'CHALLENGE',
    };

    return { principal, session };
}

// --- CENTRALIZED AUTHENTICATION MIDDLEWARE ---

/**
 * Validates JWT access token + DB session state, expiration, revocation, and user status.
 * Never accepts x-session-id alone or enrollment tokens.
 */
export const requireAuthentication = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { principal, session } = await validateJwtAndSession(req);
        req.user = principal;
        req.authSession = session;
        next();
    } catch (error) {
        next(error);
    }
};

/**
 * Verifies full ACTIVE session via JWT + DB session validation.
 */
export const requireActiveSession = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { principal, session } = await validateJwtAndSession(req);

        if (session.status !== 'ACTIVE') {
            let action: string | undefined = undefined;
            if (session.status === 'STEP_UP_REQUIRED') action = 'STEP_UP_REQUIRED';
            else if (session.status === 'RESTRICTED') action = 'RESTRICTED';
            else if (session.status === 'LOCKED') action = 'LOCKED';
            return next(new AppError(403, 'Forbidden: Active session required.', action));
        }

        req.user = principal;
        req.authSession = session;
        next();
    } catch (error) {
        next(error);
    }
};

/**
 * Verifies intermediate challenge session during pre-JWT login steps (Face/Voice/MFA).
 */
export const requireChallengeSession = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { principal, session } = await validateChallengeSessionHeader(req);
        req.user = principal;
        req.authSession = session;
        next();
    } catch (error) {
        next(error);
    }
};

/**
 * Validates enrollment-only authorization token. Cannot be used as an unrestricted session credential.
 */
export const requireEnrollmentAuthorization = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const principal = await validateEnrollmentTokenHeader(req);
        req.user = principal;
        next();
    } catch (error) {
        next(error);
    }
};

/**
 * For enrollment/re-enrollment routes: requires valid enrollment token OR valid Bearer JWT session.
 * Never accepts standalone x-session-id headers.
 */
export const requireActiveSessionOrEnrollmentToken = async (req: Request, res: Response, next: NextFunction) => {
    try {
        if (req.headers['x-enrollment-token']) {
            req.user = await validateEnrollmentTokenHeader(req);
            return next();
        }
        const { principal, session } = await validateJwtAndSession(req);
        const allowedStates = ['ACTIVE', 'STEP_UP_REQUIRED', 'RESTRICTED'];
        if (!allowedStates.includes(session.status)) {
            return next(new AppError(403, `Forbidden: Valid authenticated session required. Current state: ${session.status}`));
        }
        req.user = principal;
        req.authSession = session;
        return next();
    } catch (err) {
        next(err);
    }
};

/**
 * Dedicated middleware for /api/auth/generate-challenge and /api/ai/chat:
 * accepts enrollment token, authenticated JWT session, or pre-JWT challenge session.
 */
export const requireAuthenticatedContext = async (req: Request, res: Response, next: NextFunction) => {
    try {
        if (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
            const { principal, session } = await validateJwtAndSession(req);
            req.user = principal;
            req.authSession = session;
            return next();
        }
        if (req.headers['x-session-id']) {
            const { principal, session } = await validateChallengeSessionHeader(req);
            req.user = principal;
            req.authSession = session;
            return next();
        }
        if (req.headers['x-enrollment-token']) {
            req.user = await validateEnrollmentTokenHeader(req);
            return next();
        }
        return next(new AppError(401, 'Unauthorized: Authentication context required'));
    } catch (err) {
        next(err);
    }
};

// --- AUTHORIZATION MIDDLEWARE ---

export const authorize = (allowedRoles: string[]) => {
    return (req: Request, res: Response, next: NextFunction) => {
        if (!req.user || req.user.tokenType !== 'ACCESS') {
            return next(new AppError(401, 'Unauthorized: Authenticated access token required'));
        }
        if (!allowedRoles.includes(req.user.role)) {
            return next(new AppError(403, `Access Denied: Requires one of roles [${allowedRoles.join(', ')}]`));
        }
        next();
    };
};

export const requireAdministrator = authorize(['ADMIN', 'PRIMARY_ADMIN']);
export const requirePrimaryAdministrator = authorize(['PRIMARY_ADMIN']);

export const requireRecentAuthentication = (maxAgeSeconds: number = 900) => {
    return (req: Request, res: Response, next: NextFunction) => {
        if (!req.user || req.user.tokenType !== 'ACCESS') {
            return next(new AppError(401, 'Unauthorized: Authenticated access token required'));
        }
        const nowSeconds = Math.floor(Date.now() / 1000);
        if (nowSeconds - req.user.authenticationTimestamp > maxAgeSeconds) {
            return next(new AppError(403, 'Forbidden: Recent authentication required for this operation', 'STEP_UP_REQUIRED'));
        }
        next();
    };
};

export const requirePrivilegedAction = async (req: Request, res: Response, next: NextFunction) => {
    try {
        if (!req.user || req.user.tokenType !== 'ACCESS' || !req.user.sessionId) {
            return next(new AppError(401, 'Unauthorized: Authenticated session required for privileged action.'));
        }

        const userId = req.user.id;
        const sessionId = req.user.sessionId;
        const session = req.authSession || (await prisma.authSession.findUnique({ where: { id: sessionId } }));

        if (!session || session.revokedAt || !session.isActive) {
            return next(new AppError(403, 'Forbidden: Invalid or revoked session.'));
        }

        const serverReceiptTime = new Date();
        const lastUpdatedTime = session.updatedAt ? session.updatedAt.getTime() : session.createdAt.getTime();
        const elapsedSeconds = (serverReceiptTime.getTime() - lastUpdatedTime) / 1000;

        const riskEvents: any[] = [];
        if (elapsedSeconds >= 150) {
            riskEvents.push({ type: 'SESSION_ANOMALY', severity: 85, timestamp: serverReceiptTime, description: `Heartbeat abandoned: missing for ${Math.round(elapsedSeconds)}s` });
        } else if (elapsedSeconds >= 75) {
            riskEvents.push({ type: 'SESSION_ANOMALY', severity: 55, timestamp: serverReceiptTime, description: `Stale heartbeat: missing for ${Math.round(elapsedSeconds)}s` });
        } else if (elapsedSeconds >= 36) {
            riskEvents.push({ type: 'SESSION_ANOMALY', severity: 35, timestamp: serverReceiptTime, description: `Delayed heartbeat: ${Math.round(elapsedSeconds)}s interval` });
        }

        if (session.riskLevel === 'CRITICAL') {
            riskEvents.push({ type: 'SECURITY_EVENT', severity: 100, timestamp: serverReceiptTime, description: `Manual CRITICAL risk override` });
        }

        const { AdaptiveAuthenticationService } = require('./services/adaptiveAuth.service');
        const decision = await AdaptiveAuthenticationService.evaluateAuthenticationEvent(
            userId, sessionId, 'CONTINUOUS', [], riskEvents
        );

        if (decision.action === 'ALLOW' || decision.action === 'OBSERVE') {
            return next();
        } else if (decision.action === 'REQUIRE_MFA') {
            return res.status(403).json({
                success: false,
                error: 'Step-up authentication required',
                action: 'STEP_UP_REQUIRED',
                decision
            });
        } else {
            return res.status(403).json({
                success: false,
                error: 'Action restricted by security policy',
                action: decision.action,
                decision
            });
        }
    } catch (err) {
        next(err);
    }
};

// --- VALIDATION ---
export const validateEnrollment = (req: Request, res: Response, next: NextFunction) => {
    const { userId, modality } = req.body;
    const validModalities = ['face', 'voice', 'palm', 'behavioral'];

    if (!userId || typeof userId !== 'string') {
        return next(new AppError(400, 'Validation Error: userId is required and must be a string'));
    }

    if (!modality || !validModalities.includes(modality)) {
        return next(new AppError(400, `Validation Error: Invalid modality. Allowed: ${validModalities.join(', ')}`));
    }

    next();
};

// --- ERROR HANDLER ---
export const errorHandler = (err: any, req: any, res: any, next: NextFunction) => {
    const statusCode = err.statusCode || 500;

    logger.error(`[ERROR] ${req.method} ${req.url} - Status: ${statusCode} - Message: ${err.message}`);
    if (process.env.NODE_ENV !== 'production') {
        logger.error(err.stack);
    }

    if (err.name === 'ZodError') {
        const issues = err.issues || err.errors || [];
        const messages = issues.map((e: any) => `${(e.path || []).join('.')}: ${e.message}`).join(', ');
        return res.status(400).json({ success: false, error: { code: 400, message: `Validation Error - ${messages}` } });
    }

    const message = statusCode >= 500 && process.env.NODE_ENV === 'production'
        ? 'Internal Server Error'
        : (err.message || 'Internal Server Error');

    const responsePayload: any = {
        success: false,
        error: {
            code: statusCode,
            message: message
        }
    };

    if (err.action) {
        responsePayload.action = err.action;
    }

    res.status(statusCode).json(responsePayload);
};
