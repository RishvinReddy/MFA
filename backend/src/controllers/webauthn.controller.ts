import { Request, Response, NextFunction } from 'express';
import {
    generateRegistrationOptions,
    verifyRegistrationResponse,
    generateAuthenticationOptions,
    verifyAuthenticationResponse,
} from '@simplewebauthn/server';
import { AuthenticatorTransport } from '@simplewebauthn/typescript-types';
import prisma from '../prisma';
import { AppError } from '../middleware';
import { AuthService } from '../services/auth.service';
import { logEvent } from '../services/audit.service';
import { extractClientMetadata, sendSessionTokens } from '../utils/clientContext';
import { logger } from '../utils/logger';

const RP_NAME = process.env.WEBAUTHN_RP_NAME || 'BioShield MFA';
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const authService = new AuthService();

function getRpId(): string {
    const rpId = process.env.WEBAUTHN_RP_ID?.trim();
    if (!rpId) {
        if (process.env.NODE_ENV === 'production') {
            throw new Error('CRITICAL: WEBAUTHN_RP_ID must be configured in production.');
        }
        return 'localhost';
    }
    return rpId;
}

function getAllowedOrigins(): string[] {
    const raw = process.env.WEBAUTHN_ORIGIN?.trim();
    if (!raw) {
        if (process.env.NODE_ENV === 'production') {
            throw new Error('CRITICAL: WEBAUTHN_ORIGIN must be configured in production.');
        }
        return ['http://localhost:8080', 'http://localhost:5173', 'http://localhost:3000'];
    }
    return raw
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean);
}

function extractChallengeFromResponse(credentialResponse: any): string | null {
    try {
        const clientDataB64 = credentialResponse?.response?.clientDataJSON;
        if (!clientDataB64 || typeof clientDataB64 !== 'string') return null;
        const json = JSON.parse(Buffer.from(clientDataB64, 'base64url').toString('utf8'));
        return typeof json?.challenge === 'string' ? json.challenge : null;
    } catch {
        return null;
    }
}

export const generateRegistrationOptionsHandler = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user!.id;
        const user = await prisma.user.findUnique({ where: { id: userId } });
        if (!user || user.status === 'DISABLED' || user.status === 'LOCKED') {
            return res.status(403).json({ success: false, message: 'Account unavailable' });
        }

        const rpId = getRpId();
        const userCredentials = await prisma.webAuthnCredential.findMany({
            where: { userId, revokedAt: null },
        });

        const options = await generateRegistrationOptions({
            rpName: RP_NAME,
            rpID: rpId,
            userID: user.id,
            userName: user.email,
            userDisplayName: user.fullName || user.email,
            timeout: 300000,
            attestationType: 'none',
            excludeCredentials: userCredentials.map((cred) => ({
                id: new Uint8Array(Buffer.from(cred.credentialId, 'base64url')),
                type: 'public-key' as const,
                transports: cred.transports ? (JSON.parse(cred.transports) as AuthenticatorTransport[]) : undefined,
            })),
            authenticatorSelection: {
                residentKey: 'preferred',
                userVerification: 'required',
            },
        });

        const now = new Date();
        await prisma.$transaction(async (tx) => {
            await tx.webAuthnChallenge.updateMany({
                where: { userId, ceremonyType: 'REGISTRATION', consumedAt: null },
                data: { consumedAt: now },
            });
            await tx.webAuthnChallenge.create({
                data: {
                    challenge: options.challenge,
                    ceremonyType: 'REGISTRATION',
                    userId,
                    sessionId: req.user?.sessionId || null,
                    rpId,
                    expiresAt: new Date(now.getTime() + CHALLENGE_TTL_MS),
                },
            });
        });

        res.json(options);
    } catch (error) {
        logger.error('WebAuthn register/options error:', error);
        next(error);
    }
};

export const verifyRegistrationHandler = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user!.id;
        const registrationResponse = req.body?.response || req.body?.body;
        const deviceName = typeof req.body?.deviceName === 'string'
            ? req.body.deviceName.trim().slice(0, 128)
            : 'Passkey Authenticator';

        if (!registrationResponse || typeof registrationResponse !== 'object') {
            return res.status(400).json({ success: false, message: 'Missing WebAuthn registration response' });
        }

        const presentedChallenge = extractChallengeFromResponse(registrationResponse);
        if (!presentedChallenge) {
            return res.status(400).json({ success: false, message: 'Malformed WebAuthn clientDataJSON' });
        }

        const now = new Date();
        const challengeRecord = await prisma.webAuthnChallenge.findUnique({
            where: { challenge: presentedChallenge },
        });

        if (
            !challengeRecord ||
            challengeRecord.ceremonyType !== 'REGISTRATION' ||
            challengeRecord.userId !== userId ||
            challengeRecord.consumedAt !== null ||
            challengeRecord.expiresAt <= now
        ) {
            return res.status(400).json({ success: false, message: 'WebAuthn registration challenge invalid, expired, or already used' });
        }

        const rpId = challengeRecord.rpId || getRpId();
        const allowedOrigins = getAllowedOrigins();

        let verification;
        try {
            verification = await verifyRegistrationResponse({
                response: registrationResponse,
                expectedChallenge: challengeRecord.challenge,
                expectedOrigin: allowedOrigins,
                expectedRPID: rpId,
                requireUserVerification: true,
            });
        } catch (err: any) {
            return res.status(400).json({
                success: false,
                message: err?.message || 'WebAuthn registration verification failed',
            });
        }

        if (!verification.verified || !verification.registrationInfo) {
            return res.status(400).json({ success: false, message: 'WebAuthn registration verification failed' });
        }

        const {
            credentialPublicKey,
            credentialID,
            counter,
            credentialDeviceType,
            credentialBackedUp,
            aaguid,
        } = verification.registrationInfo;

        const credentialIdB64 = Buffer.from(credentialID).toString('base64url');
        const publicKeyB64 = Buffer.from(credentialPublicKey).toString('base64url');
        const transports = Array.isArray(registrationResponse.response?.transports)
            ? JSON.stringify(registrationResponse.response.transports)
            : null;

        type RegTxOutcome = { ok: true; credentialDbId: string } | { ok: false; status: number; message: string };

        const outcome = await prisma.$transaction<RegTxOutcome>(async (tx) => {
            const claimed = await tx.webAuthnChallenge.updateMany({
                where: {
                    id: challengeRecord.id,
                    consumedAt: null,
                    expiresAt: { gt: now },
                },
                data: { consumedAt: now },
            });
            if (claimed.count !== 1) {
                return { ok: false, status: 400, message: 'Challenge already consumed or expired' };
            }

            const existingCred = await tx.webAuthnCredential.findUnique({
                where: { credentialId: credentialIdB64 },
            });
            if (existingCred && existingCred.userId !== userId) {
                return { ok: false, status: 409, message: 'Credential is already bound to another user' };
            }
            if (existingCred && existingCred.revokedAt === null) {
                return { ok: false, status: 409, message: 'Credential already registered for this account' };
            }

            const stored = existingCred
                ? await tx.webAuthnCredential.update({
                    where: { id: existingCred.id },
                    data: {
                        publicKey: publicKeyB64,
                        counter,
                        transports,
                        deviceName,
                        credentialDeviceType,
                        backedUp: credentialBackedUp,
                        aaguid,
                        revokedAt: null,
                    },
                })
                : await tx.webAuthnCredential.create({
                    data: {
                        userId,
                        credentialId: credentialIdB64,
                        publicKey: publicKeyB64,
                        counter,
                        transports,
                        deviceName,
                        credentialDeviceType,
                        backedUp: credentialBackedUp,
                        aaguid,
                    },
                });

            await tx.auditLog.create({
                data: {
                    userId,
                    action: 'WEBAUTHN_CREDENTIAL_REGISTERED',
                    metadata: {
                        credentialDbId: stored.id,
                        deviceName,
                        credentialDeviceType,
                        backedUp: credentialBackedUp,
                    },
                    ipAddress: req.ip || 'unknown',
                },
            });

            return { ok: true, credentialDbId: stored.id };
        });

        if (!outcome.ok) {
            return res.status(outcome.status).json({ success: false, message: outcome.message });
        }

        res.json({
            verified: true,
            success: true,
            credentialId: outcome.credentialDbId,
            deviceName,
        });
    } catch (error) {
        logger.error('WebAuthn register/verify error:', error);
        next(error);
    }
};

export const generateAuthenticationOptionsHandler = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user!.id;
        const sessionId = req.user!.sessionId!;
        const requestedEmail = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : undefined;

        if (requestedEmail && requestedEmail !== req.user!.email.toLowerCase()) {
            return res.status(403).json({ success: false, message: 'Forbidden: Email mismatch with active challenge session' });
        }

        const rpId = getRpId();
        const userCredentials = await prisma.webAuthnCredential.findMany({
            where: { userId, revokedAt: null },
        });

        const options = await generateAuthenticationOptions({
            rpID: rpId,
            timeout: 300000,
            allowCredentials: userCredentials.map((cred) => ({
                id: new Uint8Array(Buffer.from(cred.credentialId, 'base64url')),
                type: 'public-key' as const,
                transports: cred.transports ? (JSON.parse(cred.transports) as AuthenticatorTransport[]) : undefined,
            })),
            userVerification: 'required',
        });

        const now = new Date();
        await prisma.$transaction(async (tx) => {
            await tx.webAuthnChallenge.updateMany({
                where: { userId, sessionId, ceremonyType: 'AUTHENTICATION', consumedAt: null },
                data: { consumedAt: now },
            });
            await tx.webAuthnChallenge.create({
                data: {
                    challenge: options.challenge,
                    ceremonyType: 'AUTHENTICATION',
                    userId,
                    sessionId,
                    rpId,
                    expiresAt: new Date(now.getTime() + CHALLENGE_TTL_MS),
                },
            });
        });

        res.json({ options, userId });
    } catch (error) {
        logger.error('WebAuthn authenticate/options error:', error);
        next(error);
    }
};

export const verifyAuthenticationHandler = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const sessionUserId = req.user!.id;
        const sessionId = req.user!.sessionId!;
        const bodyUserId = req.body?.userId;

        if (bodyUserId && bodyUserId !== sessionUserId) {
            return res.status(403).json({ success: false, message: 'Forbidden: Session user mismatch' });
        }

        const authResponse = req.body?.response || req.body?.body;
        if (!authResponse || typeof authResponse !== 'object' || !authResponse.id) {
            return res.status(400).json({ success: false, message: 'Invalid WebAuthn assertion payload' });
        }

        const presentedChallenge = extractChallengeFromResponse(authResponse);
        if (!presentedChallenge) {
            return res.status(400).json({ success: false, message: 'Malformed WebAuthn clientDataJSON' });
        }

        const now = new Date();
        const challengeRecord = await prisma.webAuthnChallenge.findUnique({
            where: { challenge: presentedChallenge },
        });

        if (
            !challengeRecord ||
            challengeRecord.ceremonyType !== 'AUTHENTICATION' ||
            challengeRecord.userId !== sessionUserId ||
            challengeRecord.sessionId !== sessionId ||
            challengeRecord.consumedAt !== null ||
            challengeRecord.expiresAt <= now
        ) {
            return res.status(400).json({ success: false, message: 'WebAuthn challenge invalid, expired, or already used' });
        }

        const credential = await prisma.webAuthnCredential.findFirst({
            where: {
                credentialId: String(authResponse.id),
                userId: sessionUserId,
                revokedAt: null,
            },
        });

        if (!credential) {
            return res.status(400).json({ success: false, message: 'Authenticator credential not found or revoked' });
        }

        const rpId = challengeRecord.rpId || getRpId();
        const allowedOrigins = getAllowedOrigins();

        let verification;
        try {
            verification = await verifyAuthenticationResponse({
                response: authResponse,
                expectedChallenge: challengeRecord.challenge,
                expectedOrigin: allowedOrigins,
                expectedRPID: rpId,
                requireUserVerification: true,
                authenticator: {
                    credentialID: new Uint8Array(Buffer.from(credential.credentialId, 'base64url')),
                    credentialPublicKey: new Uint8Array(Buffer.from(credential.publicKey, 'base64url')),
                    counter: credential.counter,
                    transports: credential.transports
                        ? (JSON.parse(credential.transports) as AuthenticatorTransport[])
                        : undefined,
                },
            });
        } catch (err: any) {
            const msg = String(err?.message || '');
            if (msg.toLowerCase().includes('counter')) {
                await prisma.securityEvent.create({
                    data: {
                        userId: sessionUserId,
                        severity: 'HIGH',
                        description: `WebAuthn counter anomaly detected on credential ${credential.id}: ${msg}`,
                    },
                });
                return res.status(401).json({
                    success: false,
                    message: 'Authenticator counter anomaly detected; authentication rejected',
                });
            }
            return res.status(400).json({
                success: false,
                message: msg || 'WebAuthn authentication verification failed',
            });
        }

        if (!verification.verified || !verification.authenticationInfo) {
            return res.status(400).json({ success: false, message: 'WebAuthn authentication failed' });
        }

        const newCounter = verification.authenticationInfo.newCounter;
        if ((credential.counter > 0 || newCounter > 0) && newCounter <= credential.counter) {
            await prisma.securityEvent.create({
                data: {
                    userId: sessionUserId,
                    severity: 'HIGH',
                    description: `WebAuthn counter rollback/clone suspected on credential ${credential.id} (stored=${credential.counter}, got=${newCounter})`,
                },
            });
            return res.status(401).json({
                success: false,
                message: 'Authenticator counter anomaly detected; authentication rejected',
            });
        }

        type AuthTxOutcome = { ok: true } | { ok: false; status: number; message: string };
        const txOutcome = await prisma.$transaction<AuthTxOutcome>(async (tx) => {
            const claimed = await tx.webAuthnChallenge.updateMany({
                where: {
                    id: challengeRecord.id,
                    consumedAt: null,
                    expiresAt: { gt: now },
                },
                data: { consumedAt: now },
            });
            if (claimed.count !== 1) {
                return { ok: false, status: 400, message: 'WebAuthn challenge already consumed or expired' };
            }

            await tx.webAuthnCredential.update({
                where: { id: credential.id },
                data: {
                    counter: newCounter,
                    lastUsedAt: now,
                    backedUp: verification.authenticationInfo.credentialBackedUp,
                },
            });

            await tx.auditLog.create({
                data: {
                    userId: sessionUserId,
                    action: 'WEBAUTHN_AUTHENTICATION_VERIFIED',
                    metadata: {
                        sessionId,
                        credentialDbId: credential.id,
                        newCounter,
                    },
                    ipAddress: req.ip || 'unknown',
                },
            });

            return { ok: true };
        });

        if (!txOutcome.ok) {
            return res.status(txOutcome.status).json({ success: false, message: txOutcome.message });
        }

        const metadata = extractClientMetadata(req);
        const sessionTokens = await authService.finalizeSession(sessionId, sessionUserId, 'TRUSTED', {
            authMethod: 'PASSWORD_WEBAUTHN',
            assuranceLevel: 'HIGH',
            metadata,
        });

        return sendSessionTokens(res, sessionTokens, { verified: true });
    } catch (error) {
        logger.error('WebAuthn authenticate/verify error:', error);
        next(error);
    }
};

export const listCredentialsHandler = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user!.id;
        const credentials = await prisma.webAuthnCredential.findMany({
            where: { userId, revokedAt: null },
            orderBy: { createdAt: 'desc' },
            select: {
                id: true,
                deviceName: true,
                credentialDeviceType: true,
                backedUp: true,
                lastUsedAt: true,
                createdAt: true,
            },
        });
        res.json({ success: true, credentials });
    } catch (error) {
        next(error);
    }
};

export const revokeCredentialHandler = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user!.id;
        const { credentialId } = req.params;

        const cred = await prisma.webAuthnCredential.findFirst({
            where: { id: credentialId, userId, revokedAt: null },
        });
        if (!cred) {
            throw new AppError(404, 'WebAuthn credential not found');
        }

        await prisma.webAuthnCredential.update({
            where: { id: cred.id },
            data: { revokedAt: new Date() },
        });

        await logEvent({
            action: 'WEBAUTHN_CREDENTIAL_REVOKED',
            userId,
            metadata: { credentialDbId: cred.id, deviceName: cred.deviceName },
            ipAddress: req.ip || 'unknown',
        });

        res.json({ success: true, message: 'Passkey revoked successfully' });
    } catch (error) {
        next(error);
    }
};
