import axios from 'axios';
import crypto from 'crypto';
import prisma from '../prisma';
import { AppError } from '../middleware';
import { CryptoService } from './crypto.service';
import { logEvent } from './audit.service';
import { logger } from '../utils/logger';

export type EmailOtpPurpose = 'PRE_REG' | 'EMAIL_VERIFY';

const OTP_TTL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_ATTEMPTS = 3;
const RESEND_COOLDOWN_SECONDS = parseInt(process.env.EMAIL_OTP_COOLDOWN_SECONDS || '60', 10);
const PER_ACCOUNT_WINDOW_MS = 15 * 60 * 1000;
const PER_ACCOUNT_MAX_SENDS = parseInt(process.env.EMAIL_OTP_MAX_PER_ACCOUNT || '5', 10);
const PER_IP_MAX_SENDS = parseInt(process.env.EMAIL_OTP_MAX_PER_IP || '15', 10);

export class EmailOtpService {
    static normalizeEmail(email: string): string {
        return email.trim().toLowerCase();
    }

    static isValidEmail(email: string): boolean {
        return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
    }

    static hashRecipient(normalizedEmail: string, purpose: EmailOtpPurpose): string {
        return CryptoService.hashToken(`email_recipient:${purpose}:${normalizedEmail}`);
    }

    static hashOtpCode(challengeId: string, purpose: EmailOtpPurpose, normalizedEmail: string, code: string): string {
        return CryptoService.hashToken(`email_otp:${challengeId}:${purpose}:${normalizedEmail}:${code}`);
    }

    /**
     * External email transport adapter. Stubbable in automated tests.
     * Never logs OTP codes in plaintext.
     */
    static async sendTransport(recipientEmail: string, code: string, ttlMinutes: number): Promise<void> {
        if (!process.env.EMAILJS_SERVICE_ID || !process.env.EMAILJS_TEMPLATE_ID || !process.env.EMAILJS_PUBLIC_KEY) {
            logger.error('CRITICAL: EmailJS credentials not configured for Email OTP delivery.');
            throw new AppError(500, 'Email service not configured');
        }

        await axios.post('https://api.emailjs.com/api/v1.0/email/send', {
            service_id: process.env.EMAILJS_SERVICE_ID,
            template_id: process.env.EMAILJS_TEMPLATE_ID,
            user_id: process.env.EMAILJS_PUBLIC_KEY,
            accessToken: process.env.EMAILJS_PRIVATE_KEY,
            template_params: {
                to_email: recipientEmail,
                email: recipientEmail,
                user_email: recipientEmail,
                otp_code: code,
                message: code,
                time: `${ttlMinutes} minutes`,
                requestTime: new Date().toISOString(),
            },
        });
    }

    static async issueOtp(params: {
        purpose: EmailOtpPurpose;
        email: string;
        ipAddress: string;
        userId?: string;
        sessionId?: string;
    }): Promise<{ cooldownSeconds: number; expiresInSeconds: number }> {
        const normalizedEmail = this.normalizeEmail(params.email);
        if (!this.isValidEmail(normalizedEmail)) {
            throw new AppError(400, 'Invalid email address');
        }

        const now = new Date();
        const recipientHash = this.hashRecipient(normalizedEmail, params.purpose);
        const windowStart = new Date(now.getTime() - PER_ACCOUNT_WINDOW_MS);
        const cooldownCutoff = new Date(now.getTime() - RESEND_COOLDOWN_SECONDS * 1000);

        // Enforce per-IP rate limiting in DB
        if (params.ipAddress && params.ipAddress !== 'unknown') {
            const recentIpCount = await prisma.emailOtpChallenge.count({
                where: {
                    ipAddress: params.ipAddress,
                    createdAt: { gte: windowStart },
                },
            });
            if (recentIpCount >= PER_IP_MAX_SENDS) {
                throw new AppError(429, 'Too many verification requests from this IP address. Please try again later.');
            }
        }

        // Enforce per-recipient rate limit & resend cooldown
        const recentAccountChallenges = await prisma.emailOtpChallenge.findMany({
            where: {
                recipientHash,
                purpose: params.purpose,
                createdAt: { gte: windowStart },
            },
            orderBy: { lastSentAt: 'desc' },
            take: PER_ACCOUNT_MAX_SENDS + 1,
        });

        if (recentAccountChallenges.length >= PER_ACCOUNT_MAX_SENDS) {
            throw new AppError(429, 'Too many verification code requests. Please try again later.');
        }

        if (recentAccountChallenges[0] && recentAccountChallenges[0].lastSentAt > cooldownCutoff) {
            throw new AppError(429, `Please wait ${RESEND_COOLDOWN_SECONDS} seconds before requesting another verification code.`);
        }

        // Enumeration resistance for PRE_REG: if email is already registered, do not leak existence.
        if (params.purpose === 'PRE_REG') {
            const existingUser = await prisma.user.findUnique({
                where: { email: normalizedEmail },
                select: { id: true },
            });
            if (existingUser) {
                // Record synthetic attempt window so cooldown/rate-limit timing behaves uniformly,
                // without disclosing registration status or overwriting existing account state.
                const dummyId = crypto.randomUUID();
                await prisma.emailOtpChallenge.create({
                    data: {
                        id: dummyId,
                        purpose: params.purpose,
                        recipientEmail: normalizedEmail,
                        recipientHash,
                        codeHash: CryptoService.hashToken(`decoy:${dummyId}:${crypto.randomUUID()}`),
                        ipAddress: params.ipAddress,
                        lastSentAt: now,
                        expiresAt: new Date(now.getTime() + OTP_TTL_MS),
                        consumedAt: now,
                    },
                });
                return {
                    cooldownSeconds: RESEND_COOLDOWN_SECONDS,
                    expiresInSeconds: Math.floor(OTP_TTL_MS / 1000),
                };
            }
        }

        const challengeId = crypto.randomUUID();
        const code = CryptoService.generateNumericOtp(6);
        const codeHash = this.hashOtpCode(challengeId, params.purpose, normalizedEmail, code);
        const expiresAt = new Date(now.getTime() + OTP_TTL_MS);

        await prisma.$transaction(async (tx) => {
            // Invalidate previous unconsumed OTP challenges for this recipient + purpose
            await tx.emailOtpChallenge.updateMany({
                where: {
                    recipientHash,
                    purpose: params.purpose,
                    consumedAt: null,
                },
                data: { consumedAt: now },
            });

            await tx.emailOtpChallenge.create({
                data: {
                    id: challengeId,
                    purpose: params.purpose,
                    recipientEmail: normalizedEmail,
                    recipientHash,
                    userId: params.userId,
                    sessionId: params.sessionId,
                    codeHash,
                    attempts: 0,
                    maxAttempts: DEFAULT_MAX_ATTEMPTS,
                    ipAddress: params.ipAddress,
                    lastSentAt: now,
                    expiresAt,
                },
            });
        });

        try {
            await this.sendTransport(normalizedEmail, code, 5);
        } catch (err) {
            // Mark failed challenge consumed so it cannot sit live if delivery failed
            await prisma.emailOtpChallenge.updateMany({
                where: { id: challengeId, consumedAt: null },
                data: { consumedAt: new Date() },
            });
            throw err;
        }

        await logEvent({
            action: 'EMAIL_OTP_ISSUED',
            userId: params.userId,
            metadata: {
                purpose: params.purpose,
                sessionId: params.sessionId,
            },
            ipAddress: params.ipAddress,
        });

        return {
            cooldownSeconds: RESEND_COOLDOWN_SECONDS,
            expiresInSeconds: Math.floor(OTP_TTL_MS / 1000),
        };
    }

    static async verifyOtp(params: {
        purpose: EmailOtpPurpose;
        email: string;
        code: string;
        ipAddress: string;
        userId?: string;
        sessionId?: string;
    }): Promise<void> {
        const normalizedEmail = this.normalizeEmail(params.email);
        const submittedCode = typeof params.code === 'string' ? params.code.trim() : '';

        if (!this.isValidEmail(normalizedEmail) || !/^\d{6}$/.test(submittedCode)) {
            throw new AppError(400, 'Invalid email or 6-digit verification code format');
        }

        const recipientHash = this.hashRecipient(normalizedEmail, params.purpose);
        const now = new Date();

        type VerifyOutcome =
            | { ok: true; challengeId: string }
            | { ok: false; statusCode: number; message: string };

        const outcome = await prisma.$transaction<VerifyOutcome>(async (tx) => {
            const whereClause: any = {
                recipientHash,
                purpose: params.purpose,
                consumedAt: null,
            };
            if (params.userId) {
                whereClause.userId = params.userId;
            }
            if (params.sessionId) {
                whereClause.sessionId = params.sessionId;
            }

            const challenge = await tx.emailOtpChallenge.findFirst({
                where: whereClause,
                orderBy: { createdAt: 'desc' },
            });

            if (!challenge) {
                return { ok: false, statusCode: 400, message: 'Verification code expired or not requested' };
            }

            if (challenge.expiresAt <= now) {
                await tx.emailOtpChallenge.updateMany({
                    where: { id: challenge.id, consumedAt: null },
                    data: { consumedAt: now },
                });
                return { ok: false, statusCode: 400, message: 'Verification code has expired' };
            }

            if (challenge.attempts >= challenge.maxAttempts) {
                await tx.emailOtpChallenge.updateMany({
                    where: { id: challenge.id, consumedAt: null },
                    data: { consumedAt: now },
                });
                return { ok: false, statusCode: 429, message: 'Too many failed attempts. Request a new code.' };
            }

            const candidateHash = this.hashOtpCode(challenge.id, params.purpose, normalizedEmail, submittedCode);
            const matches = CryptoService.constantTimeEqual(candidateHash, challenge.codeHash);

            if (!matches) {
                const nextAttempts = challenge.attempts + 1;
                const locked = nextAttempts >= challenge.maxAttempts;
                await tx.emailOtpChallenge.update({
                    where: { id: challenge.id },
                    data: {
                        attempts: nextAttempts,
                        ...(locked ? { consumedAt: now } : {}),
                    },
                });
                return {
                    ok: false,
                    statusCode: locked ? 429 : 400,
                    message: locked
                        ? 'Too many failed attempts. Request a new code.'
                        : 'Invalid verification code',
                };
            }

            // Atomic single-use claim prevents concurrent replay
            const claimed = await tx.emailOtpChallenge.updateMany({
                where: {
                    id: challenge.id,
                    consumedAt: null,
                    expiresAt: { gt: now },
                },
                data: {
                    consumedAt: now,
                },
            });

            if (claimed.count !== 1) {
                return { ok: false, statusCode: 400, message: 'Verification code already used or expired' };
            }

            await tx.auditLog.create({
                data: {
                    userId: params.userId,
                    action: 'EMAIL_OTP_VERIFIED',
                    metadata: {
                        purpose: params.purpose,
                        sessionId: params.sessionId,
                        challengeId: challenge.id,
                    },
                    ipAddress: params.ipAddress,
                },
            });

            return { ok: true, challengeId: challenge.id };
        });

        if (!outcome.ok) {
            throw new AppError(outcome.statusCode, outcome.message);
        }
    }
}
