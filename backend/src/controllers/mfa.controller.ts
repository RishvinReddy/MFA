import { Request, Response, NextFunction } from 'express';
import * as speakeasy from 'speakeasy';
import * as QRCode from 'qrcode';
import prisma from '../prisma';
import { AppError } from '../middleware';
import { logger } from '../utils/logger';
import { CryptoService } from '../services/crypto.service';
import { AuthService } from '../services/auth.service';
import { EmailOtpService } from '../services/emailOtp.service';
import { RecoveryService } from '../services/recovery.service';
import { RefreshTokenService } from '../services/refreshToken.service';
import { logEvent } from '../services/audit.service';
import { extractClientMetadata, sendSessionTokens } from '../utils/clientContext';

const authService = new AuthService();

/**
 * Verifies a 6-digit TOTP against encrypted secret with strict window (±1 step = ±30s)
 * and atomic per-step replay prevention.
 */
async function verifyAndConsumeTotpStep(
    record: { id: string; secretCiphertext: string; lastUsedStep: number | null; enabled: boolean; revokedAt: Date | null },
    rawToken: unknown
): Promise<{ valid: boolean; reason?: string; step?: number }> {
    const token = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (!token) {
        return { valid: false, reason: 'Invalid code' };
    }
    if (!record.enabled || record.revokedAt) {
        return { valid: false, reason: 'TOTP authenticator is disabled or revoked' };
    }

    const secret = CryptoService.decryptTotpSecret(record.secretCiphertext);
    const currentStep = Math.floor(Date.now() / 30000);

    let matchedStep: number | null = null;
    for (const delta of [0, -1, 1]) {
        const expected = speakeasy.totp({
            secret,
            encoding: 'base32',
            time: (currentStep + delta) * 30,
        });
        if (CryptoService.constantTimeEqual(token, expected)) {
            matchedStep = currentStep + delta;
            break;
        }
    }

    const valid = speakeasy.totp.verify({
        secret,
        encoding: 'base32',
        token,
        window: 1,
    });

    if (!valid) {
        return { valid: false, reason: 'Invalid code' };
    }

    const stepToRecord = matchedStep ?? currentStep;
    const claimed = await prisma.totpSecret.updateMany({
        where: {
            id: record.id,
            enabled: true,
            revokedAt: null,
            OR: [{ lastUsedStep: null }, { lastUsedStep: { lt: stepToRecord } }],
        },
        data: { lastUsedStep: stepToRecord },
    });

    if (claimed.count !== 1) {
        return { valid: false, reason: 'TOTP code already used. Please wait for the next 30-second code.' };
    }

    return { valid: true, step: stepToRecord };
}

export const setupTotp = async (req: Request, res: Response) => {
    try {
        const userId = req.user!.id;
        const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, status: true } });
        if (!user) return res.status(404).json({ success: false, message: 'User not found' });

        // Prevent unverified overwrite of an already active verified TOTP via setup endpoint
        if (req.user!.tokenType === 'ACCESS') {
            const existing = await prisma.totpSecret.findUnique({ where: { userId } });
            if (existing && existing.enabled && !existing.revokedAt && existing.verifiedAt) {
                return res.status(409).json({
                    success: false,
                    message: 'TOTP is already active. Use /api/mfa/totp/rotate/options with recent authentication.',
                });
            }
        }

        const secret = speakeasy.generateSecret({
            length: 20,
            name: user.email ? `BioShield (${user.email})` : 'BioShield MFA',
        });

        const secretCiphertext = CryptoService.encryptTotpSecret(secret.base32, 1);

        await prisma.totpSecret.upsert({
            where: { userId },
            update: {
                secretCiphertext,
                keyVersion: 1,
                enabled: true,
                verifiedAt: null,
                lastUsedStep: null,
                revokedAt: null,
            },
            create: {
                userId,
                secretCiphertext,
                keyVersion: 1,
                enabled: true,
                verifiedAt: null,
                lastUsedStep: null,
                revokedAt: null,
            },
        });

        const qr = await QRCode.toDataURL(secret.otpauth_url!);
        res.json({ success: true, qr });
    } catch (error) {
        logger.error('setupTotp Error:', error);
        res.status(500).json({ success: false, message: 'Error setting up TOTP' });
    }
};

export const verifyTotpSetup = async (req: Request, res: Response) => {
    try {
        const userId = req.user!.id;
        const { token } = req.body;

        const record = await prisma.totpSecret.findUnique({ where: { userId } });
        if (!record) return res.status(400).json({ success: false, message: 'Setup MFA first' });

        const check = await verifyAndConsumeTotpStep(record, token);
        if (!check.valid) {
            return res.status(check.reason?.includes('already used') ? 401 : 400).json({
                success: false,
                message: check.reason || 'Invalid code',
            });
        }

        const now = new Date();
        await prisma.$transaction(async (tx) => {
            await tx.totpSecret.update({
                where: { id: record.id },
                data: {
                    verifiedAt: now,
                    enabled: true,
                    revokedAt: null,
                },
            });

            await tx.user.update({
                where: { id: userId },
                data: { mfaEnabled: true },
            });
        });

        const state = await prisma.enrollmentState.upsert({
            where: { userId },
            update: { recoveryConfigured: true },
            create: { userId, recoveryConfigured: true },
        });

        const user = await prisma.user.findUnique({ where: { id: userId }, select: { status: true } });
        let isFullyEnrolled = false;

        if (
            user?.status === 'RECOVERY_REQUIRED' ||
            (state.passwordEnrolled && state.faceEnrolled && state.voiceEnrolled && state.recoveryConfigured)
        ) {
            await prisma.user.update({
                where: { id: userId },
                data: { status: 'ACTIVE' },
            });
            await prisma.enrollmentToken.updateMany({
                where: { userId, usedAt: null },
                data: { usedAt: now },
            });
            isFullyEnrolled = true;
        }

        await logEvent({
            action: 'TOTP_SETUP_VERIFIED',
            userId,
            metadata: { isFullyEnrolled },
            ipAddress: req.ip || 'unknown',
        });

        res.json({ success: true, message: 'MFA Enabled', isFullyEnrolled });
    } catch (error) {
        logger.error('verifyTotpSetup Error:', error);
        res.status(500).json({ success: false, message: 'Verification failed' });
    }
};

export const rotateTotpOptions = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user!.id;
        const { currentToken } = req.body || {};

        const existing = await prisma.totpSecret.findUnique({ where: { userId } });
        if (!existing || !existing.enabled || existing.revokedAt) {
            throw new AppError(400, 'No active TOTP authenticator to rotate');
        }

        const check = await verifyAndConsumeTotpStep(existing, currentToken);
        if (!check.valid) {
            return res.status(401).json({ success: false, message: check.reason || 'Current TOTP code invalid' });
        }

        const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
        const newSecret = speakeasy.generateSecret({
            length: 20,
            name: user?.email ? `BioShield (${user.email})` : 'BioShield MFA',
        });

        const sealedPayload = JSON.stringify({
            userId,
            secretBase32: newSecret.base32,
            issuedAtMs: Date.now(),
            expMs: Date.now() + 5 * 60 * 1000,
        });
        const rotationToken = CryptoService.encryptSecret(sealedPayload, 'totp', 1);
        const qr = await QRCode.toDataURL(newSecret.otpauth_url!);

        res.json({
            success: true,
            qr,
            rotationToken,
            expiresInSeconds: 300,
        });
    } catch (error) {
        next(error);
    }
};

export const rotateTotpVerify = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user!.id;
        const { rotationToken, newToken } = req.body || {};

        if (!rotationToken || typeof rotationToken !== 'string' || !newToken || typeof newToken !== 'string') {
            throw new AppError(400, 'rotationToken and newToken are required');
        }

        let payload: { userId: string; secretBase32: string; issuedAtMs: number; expMs: number };
        try {
            payload = JSON.parse(CryptoService.decryptSecret(rotationToken, 'totp'));
        } catch {
            throw new AppError(400, 'Invalid or tampered rotationToken');
        }

        if (payload.userId !== userId) {
            throw new AppError(403, 'Forbidden: Rotation token user mismatch');
        }
        if (Date.now() > payload.expMs) {
            throw new AppError(400, 'Rotation token expired');
        }

        const existing = await prisma.totpSecret.findUnique({ where: { userId } });
        if (!existing) {
            throw new AppError(400, 'TOTP configuration not found');
        }
        if (existing.rotatedAt && payload.issuedAtMs <= existing.rotatedAt.getTime()) {
            throw new AppError(400, 'Rotation token already consumed or superseded');
        }

        const valid = speakeasy.totp.verify({
            secret: payload.secretBase32,
            encoding: 'base32',
            token: newToken.trim(),
            window: 1,
        });
        if (!valid) {
            return res.status(400).json({ success: false, message: 'Invalid verification code for new TOTP secret' });
        }

        const now = new Date();
        const currentStep = Math.floor(Date.now() / 30000);
        const encrypted = CryptoService.encryptTotpSecret(payload.secretBase32, 1);

        await prisma.totpSecret.update({
            where: { id: existing.id },
            data: {
                secretCiphertext: encrypted,
                keyVersion: 1,
                enabled: true,
                revokedAt: null,
                verifiedAt: now,
                rotatedAt: now,
                lastUsedStep: currentStep,
            },
        });

        await logEvent({
            action: 'TOTP_SECRET_ROTATED',
            userId,
            metadata: { sessionId: req.user?.sessionId },
            ipAddress: req.ip || 'unknown',
        });

        res.json({ success: true, message: 'TOTP secret rotated successfully' });
    } catch (error) {
        next(error);
    }
};

export const revokeTotp = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user!.id;
        const { password, token } = req.body || {};
        if (!password || !token) {
            throw new AppError(400, 'Current password and TOTP code are required to disable TOTP');
        }

        const user = await prisma.user.findUnique({ where: { id: userId } });
        if (!user) throw new AppError(404, 'User not found');

        const pwCheck = await CryptoService.verifyPassword(user.passwordHash, password);
        if (!pwCheck.valid) {
            throw new AppError(401, 'Invalid password');
        }

        const record = await prisma.totpSecret.findUnique({ where: { userId } });
        if (!record || !record.enabled || record.revokedAt) {
            throw new AppError(400, 'TOTP authenticator is not currently enabled');
        }

        const check = await verifyAndConsumeTotpStep(record, token);
        if (!check.valid) {
            return res.status(401).json({ success: false, message: check.reason || 'Invalid TOTP code' });
        }

        const now = new Date();
        const activePasskeyCount = await prisma.webAuthnCredential.count({
            where: { userId, revokedAt: null },
        });

        await prisma.totpSecret.update({
            where: { id: record.id },
            data: {
                enabled: false,
                revokedAt: now,
                lastUsedStep: null,
            },
        });

        let requiresReenrollment = false;
        if (activePasskeyCount === 0) {
            requiresReenrollment = true;
            await prisma.user.update({
                where: { id: userId },
                data: { mfaEnabled: false, status: 'ENROLLMENT_REQUIRED' },
            });
            await RefreshTokenService.revokeAllUserSessions(userId, undefined, 'TOTP_REVOKED_REENROLLMENT');
        }

        await logEvent({
            action: 'TOTP_REVOKED',
            userId,
            metadata: { activePasskeyCount, requiresReenrollment },
            ipAddress: req.ip || 'unknown',
        });

        res.json({
            success: true,
            totpDisabled: true,
            mfaEnabled: activePasskeyCount > 0,
            requiresReenrollment,
            message: requiresReenrollment
                ? 'TOTP revoked. Account requires re-enrollment because no alternative passkey is registered.'
                : 'TOTP disabled; WebAuthn passkey remains active.',
        });
    } catch (error) {
        next(error);
    }
};

export const verifyLoginTotp = async (req: Request, res: Response) => {
    try {
        const { userId: bodyUserId, token } = req.body;
        const sessionId = req.user?.sessionId || (req.headers['x-session-id'] as string);

        if (!sessionId) {
            return res.status(401).json({ success: false, message: 'Missing x-session-id header' });
        }

        const session = await prisma.authSession.findUnique({ where: { id: sessionId } });
        if (!session || session.revokedAt || !session.isActive) {
            return res.status(404).json({ success: false, message: 'Session not found or revoked' });
        }

        if (session.expiresAt && session.expiresAt <= new Date()) {
            return res.status(401).json({ success: false, message: 'Session expired' });
        }

        if (session.status !== 'VOICE_VERIFIED') {
            return res.status(403).json({ success: false, message: 'Forbidden: Session has not passed biometric verification.' });
        }

        if (bodyUserId && session.userId !== bodyUserId) {
            return res.status(403).json({ success: false, message: 'Forbidden: Session user mismatch.' });
        }

        const userId = session.userId;
        const user = await prisma.user.findUnique({ where: { id: userId } });
        if (!user || user.status !== 'ACTIVE') {
            return res.status(403).json({ success: false, message: 'Account unavailable or disabled' });
        }

        const record = await prisma.totpSecret.findUnique({ where: { userId } });
        if (!record || !record.enabled || record.revokedAt) {
            return res.status(400).json({ success: false, message: 'TOTP MFA not set up or has been revoked' });
        }

        const check = await verifyAndConsumeTotpStep(record, token);
        if (!check.valid) {
            return res.status(check.reason?.includes('already used') ? 401 : 400).json({
                success: false,
                message: check.reason || 'Invalid code',
            });
        }

        const metadata = extractClientMetadata(req);
        const sessionTokens = await authService.finalizeSession(sessionId, userId, 'TRUSTED', {
            authMethod: 'PASSWORD_FACE_VOICE_TOTP',
            assuranceLevel: 'HIGH',
            metadata,
        });

        return sendSessionTokens(res, sessionTokens);
    } catch (error) {
        logger.error('verifyLoginTotp Error:', error);
        res.status(500).json({ success: false, message: 'Verification failed' });
    }
};

export const sendEmailOtp = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const authenticatedUserId = req.user?.id;
        const requestedUserId = req.body?.userId;
        if (requestedUserId && authenticatedUserId && requestedUserId !== authenticatedUserId) {
            return res.status(403).json({ success: false, message: 'Forbidden: User mismatch' });
        }
        const userId = authenticatedUserId;
        if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const user = await prisma.user.findUnique({ where: { id: userId } });
        if (!user) return res.status(404).json({ success: false, message: 'User not found' });

        const result = await EmailOtpService.issueOtp({
            purpose: 'EMAIL_VERIFY',
            email: user.email,
            userId: user.id,
            sessionId: req.user?.sessionId,
            ipAddress: req.ip || 'unknown',
        });

        res.json({
            success: true,
            message: 'Email sent',
            ...result,
        });
    } catch (error) {
        next(error);
    }
};

export const verifyEmail = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const authenticatedUserId = req.user?.id;
        const { userId: requestedUserId, token } = req.body || {};
        if (requestedUserId && authenticatedUserId && requestedUserId !== authenticatedUserId) {
            return res.status(403).json({ success: false, message: 'Forbidden: User mismatch' });
        }
        const userId = authenticatedUserId;
        if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const user = await prisma.user.findUnique({ where: { id: userId } });
        if (!user) return res.status(404).json({ success: false, message: 'User not found' });

        if (user.emailVerified) {
            return res.status(400).json({ success: false, message: 'Email already verified' });
        }

        await EmailOtpService.verifyOtp({
            purpose: 'EMAIL_VERIFY',
            email: user.email,
            code: token,
            userId: user.id,
            sessionId: req.user?.sessionId,
            ipAddress: req.ip || 'unknown',
        });

        await prisma.user.update({
            where: { id: userId },
            data: { emailVerified: true },
        });

        res.json({ success: true, message: 'Email verified successfully' });
    } catch (error) {
        next(error);
    }
};

export const sendPreRegOtp = async (req: Request, res: Response) => {
    try {
        const { email } = req.body || {};
        if (!email || typeof email !== 'string') {
            return res.status(400).json({ success: false, message: 'Email required' });
        }

        const result = await EmailOtpService.issueOtp({
            purpose: 'PRE_REG',
            email,
            ipAddress: req.ip || 'unknown',
        });

        res.json({
            success: true,
            message: 'If the address is eligible, a verification code has been sent.',
            ...result,
        });
    } catch (error: any) {
        const status = error instanceof AppError ? error.statusCode : 500;
        res.status(status).json({ success: false, message: error?.message || 'Failed to send verification email' });
    }
};

export const verifyPreRegOtp = async (req: Request, res: Response) => {
    try {
        const { email, code } = req.body || {};
        if (!email || !code) {
            return res.status(400).json({ success: false, message: 'Email and code required' });
        }

        await EmailOtpService.verifyOtp({
            purpose: 'PRE_REG',
            email,
            code,
            ipAddress: req.ip || 'unknown',
        });

        res.json({ success: true, message: 'Email verified successfully' });
    } catch (error: any) {
        const status = error instanceof AppError ? error.statusCode : 500;
        res.status(status).json({ success: false, message: error?.message || 'Verification failed' });
    }
};

export const generateRecoveryCodesHandler = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user!.id;
        if (req.user!.tokenType === 'ACCESS') {
            const nowSeconds = Math.floor(Date.now() / 1000);
            if (nowSeconds - req.user!.authenticationTimestamp > 900) {
                throw new AppError(403, 'Forbidden: Recent authentication required to regenerate recovery codes', 'STEP_UP_REQUIRED');
            }
        }

        const result = await RecoveryService.generateRecoveryCodes(userId, req.ip || 'unknown');
        res.json({
            success: true,
            displayOnceWarning: 'Store these single-use recovery codes securely. They will not be shown again.',
            ...result,
        });
    } catch (error) {
        next(error);
    }
};

export const getRecoveryStatusHandler = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const status = await RecoveryService.getRecoveryStatus(req.user!.id);
        res.json({ success: true, ...status });
    } catch (error) {
        next(error);
    }
};

export const verifyRecoveryCodeHandler = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user!.id;
        const sessionId = req.user!.sessionId!;
        const code = req.body?.code || req.body?.recoveryCode;
        if (!code || typeof code !== 'string') {
            throw new AppError(400, 'Recovery code required');
        }

        const result = await RecoveryService.consumeRecoveryCodeForReset({
            userId,
            sessionId,
            code,
            ipAddress: req.ip || 'unknown',
        });

        res.json({
            success: true,
            recoveryMode: true,
            requiresMfaReenrollment: true,
            enrollmentToken: result.enrollmentToken,
            remainingCodes: result.remainingCodes,
            message: 'Recovery code accepted. All prior sessions revoked; re-enroll your MFA authenticator to restore access.',
        });
    } catch (error) {
        next(error);
    }
};
