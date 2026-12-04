import { Request, Response } from 'express';
import * as speakeasy from 'speakeasy';
import * as QRCode from 'qrcode';
import prisma from '../prisma';
import axios from 'axios';
import { logger } from '../utils/logger';
import { cacheService } from '../services/cache.service';
import { CryptoService } from '../services/crypto.service';

export const setupTotp = async (req: Request, res: Response) => {
    try {
        const userId = req.user!.id;
        const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
        const secret = speakeasy.generateSecret({
            length: 20,
            name: user?.email ? `BioShield (${user.email})` : 'BioShield MFA',
        });

        const secretCiphertext = CryptoService.encryptTotpSecret(secret.base32, 1);

        await prisma.totpSecret.upsert({
            where: { userId },
            update: { secretCiphertext, keyVersion: 1 },
            create: { userId, secretCiphertext, keyVersion: 1 },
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

        const secret = CryptoService.decryptTotpSecret(record.secretCiphertext);

        const valid = speakeasy.totp.verify({
            secret,
            encoding: 'base32',
            token,
        });

        if (!valid) return res.status(400).json({ success: false, message: 'Invalid code' });

        await prisma.user.update({
            where: { id: userId },
            data: { mfaEnabled: true },
        });

        const state = await prisma.enrollmentState.upsert({
            where: { userId },
            update: { recoveryConfigured: true },
            create: { userId, recoveryConfigured: true },
        });

        let isFullyEnrolled = false;
        if (state.passwordEnrolled && state.faceEnrolled && state.voiceEnrolled && state.recoveryConfigured) {
            await prisma.user.update({
                where: { id: userId },
                data: { status: 'ACTIVE' },
            });
            await prisma.enrollmentToken.updateMany({
                where: { userId, usedAt: null },
                data: { usedAt: new Date() },
            });
            isFullyEnrolled = true;
        }

        res.json({ success: true, message: 'MFA Enabled', isFullyEnrolled });
    } catch (error) {
        logger.error('verifyTotpSetup Error:', error);
        res.status(500).json({ success: false, message: 'Verification failed' });
    }
};

export const sendEmailOtp = async (req: Request, res: Response) => {
    try {
        const authenticatedUserId = req.user?.id;
        const requestedUserId = req.body?.userId;
        if (requestedUserId && authenticatedUserId && requestedUserId !== authenticatedUserId) {
            return res.status(403).json({ success: false, message: 'Forbidden: User mismatch' });
        }
        const userId = authenticatedUserId || requestedUserId;
        if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const user = await prisma.user.findUnique({ where: { id: userId } });
        if (!user) return res.status(404).json({ success: false, message: 'User not found' });

        const record = await prisma.totpSecret.findUnique({ where: { userId } });
        if (!record) return res.status(400).json({ success: false, message: 'MFA not set up' });

        const secret = CryptoService.decryptTotpSecret(record.secretCiphertext);

        const token = speakeasy.totp({
            secret,
            encoding: 'base32',
        });

        if (process.env.EMAILJS_SERVICE_ID && process.env.EMAILJS_TEMPLATE_ID && process.env.EMAILJS_PUBLIC_KEY) {
            await axios.post('https://api.emailjs.com/api/v1.0/email/send', {
                service_id: process.env.EMAILJS_SERVICE_ID,
                template_id: process.env.EMAILJS_TEMPLATE_ID,
                user_id: process.env.EMAILJS_PUBLIC_KEY,
                accessToken: process.env.EMAILJS_PRIVATE_KEY,
                template_params: {
                    to_email: user.email,
                    email: user.email,
                    user_email: user.email,
                    otp_code: token,
                    message: token,
                    time: '10 minutes',
                    requestTime: new Date().toLocaleString(),
                },
            });
            res.json({ success: true, message: 'Email sent' });
        } else {
            logger.error('CRITICAL: EmailJS credentials not configured.');
            res.status(500).json({ success: false, message: 'Email service not configured' });
        }
    } catch (error) {
        logger.error('EmailJS Error:', error);
        res.status(500).json({ success: false, message: 'Failed to send email' });
    }
};

export const verifyEmail = async (req: Request, res: Response) => {
    try {
        const authenticatedUserId = req.user?.id;
        const { userId: requestedUserId, token } = req.body;
        if (requestedUserId && authenticatedUserId && requestedUserId !== authenticatedUserId) {
            return res.status(403).json({ success: false, message: 'Forbidden: User mismatch' });
        }
        const userId = authenticatedUserId || requestedUserId;
        if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const user = await prisma.user.findUnique({ where: { id: userId } });
        if (!user) return res.status(404).json({ success: false, message: 'User not found' });

        if (user.emailVerified) {
            return res.status(400).json({ success: false, message: 'Email already verified' });
        }

        const record = await prisma.totpSecret.findUnique({ where: { userId } });
        if (!record) {
            return res.status(400).json({ success: false, message: 'MFA secret not found for user' });
        }

        const secret = CryptoService.decryptTotpSecret(record.secretCiphertext);

        const valid = speakeasy.totp.verify({
            secret,
            encoding: 'base32',
            token,
            window: 5,
        });

        if (!valid) return res.status(400).json({ success: false, message: 'Invalid verification code' });

        await prisma.user.update({
            where: { id: userId },
            data: { emailVerified: true },
        });

        res.json({ success: true, message: 'Email verified successfully' });
    } catch (error) {
        logger.error('Email Verify Error:', error);
        res.status(500).json({ success: false, message: 'Verification failed' });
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
        if (!record) return res.status(400).json({ success: false, message: 'MFA not set up' });

        const secret = CryptoService.decryptTotpSecret(record.secretCiphertext);

        const valid = speakeasy.totp.verify({
            secret,
            encoding: 'base32',
            token,
            window: 5,
        });

        if (!valid) return res.status(400).json({ success: false, message: 'Invalid code' });

        const { AuthService } = require('../services/auth.service');
        const authService = new AuthService();
        const sessionTokens = await authService.finalizeSession(sessionId, userId, 'TRUSTED');

        res.json({
            success: true,
            status: 'ACTIVE',
            accessToken: sessionTokens.accessToken,
            refreshToken: sessionTokens.refreshToken,
            user: sessionTokens.user,
        });
    } catch (error) {
        logger.error('verifyLoginTotp Error:', error);
        res.status(500).json({ success: false, message: 'Verification failed' });
    }
};

export const sendPreRegOtp = async (req: Request, res: Response) => {
    try {
        const { email } = req.body;
        if (!email) return res.status(400).json({ success: false, message: 'Email required' });

        const code = CryptoService.generateNumericOtp(6);
        const cacheKey = `bioshield:otp:prereg:${email}`;
        await cacheService.set(cacheKey, JSON.stringify({ code, attempts: 0 }), 300);

        if (process.env.EMAILJS_SERVICE_ID && process.env.EMAILJS_TEMPLATE_ID && process.env.EMAILJS_PUBLIC_KEY) {
            await axios.post('https://api.emailjs.com/api/v1.0/email/send', {
                service_id: process.env.EMAILJS_SERVICE_ID,
                template_id: process.env.EMAILJS_TEMPLATE_ID,
                user_id: process.env.EMAILJS_PUBLIC_KEY,
                accessToken: process.env.EMAILJS_PRIVATE_KEY,
                template_params: {
                    to_email: email,
                    email: email,
                    user_email: email,
                    otp_code: code,
                    message: code,
                    otp: code,
                    code: code,
                    verification_code: code,
                    time: '5 minutes',
                    requestTime: new Date().toLocaleString(),
                },
            });
            res.json({ success: true, message: 'Verification code sent' });
        } else {
            logger.error('CRITICAL: EmailJS credentials not configured for pre-reg OTP.');
            res.status(500).json({ success: false, message: 'Email service not configured' });
        }
    } catch (error) {
        logger.error('Pre-Reg EmailJS Error:', error);
        res.status(500).json({ success: false, message: 'Failed to send verification email' });
    }
};

export const verifyPreRegOtp = async (req: Request, res: Response) => {
    try {
        const { email, code } = req.body;
        if (!email || !code) return res.status(400).json({ success: false, message: 'Email and code required' });

        const cacheKey = `bioshield:otp:prereg:${email}`;
        const result = await cacheService.verifyOtp(cacheKey, code, 3);

        if (result === 'NOT_FOUND') {
            return res.status(400).json({ success: false, message: 'Verification code expired or not requested' });
        }
        if (result === 'TOO_MANY_ATTEMPTS') {
            return res.status(400).json({ success: false, message: 'Too many failed attempts. Request a new code.' });
        }
        if (result === 'INVALID_CODE') {
            return res.status(400).json({ success: false, message: 'Invalid verification code' });
        }
        if (result === 'ERROR') {
            return res.status(500).json({ success: false, message: 'Verification unavailable' });
        }

        res.json({ success: true, message: 'Email verified successfully' });
    } catch (error) {
        logger.error('Pre-Reg Verify Error:', error);
        res.status(500).json({ success: false, message: 'Verification failed' });
    }
};
