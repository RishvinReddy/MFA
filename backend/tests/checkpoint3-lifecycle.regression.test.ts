import request from 'supertest';
import speakeasy from 'speakeasy';
import app from '../src/index';
import prisma from '../src/prisma';
import { generateToken } from '../src/authUtils';
import { CryptoService } from '../src/services/crypto.service';
import { RefreshTokenService } from '../src/services/refreshToken.service';
import { EmailOtpService } from '../src/services/emailOtp.service';
import { RecoveryService } from '../src/services/recovery.service';

describe('Checkpoint 3 - Authentication Lifecycle Hardening Regression Suite', () => {
    jest.setTimeout(60000);
    const createdUserIds: string[] = [];

    const createActiveUserAndSession = async (
        clientType: 'WEB' | 'DESKTOP' | 'MOBILE' | 'EXTENSION' = 'DESKTOP',
        options: { lastAuthAgeSeconds?: number; idleTimeoutSeconds?: number } = {}
    ) => {
        const email = `cp3-${clientType.toLowerCase()}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@example.com`;
        const password = 'StrongPassword123!';
        const passwordHash = await CryptoService.hashPassword(password);
        const secret = speakeasy.generateSecret({ length: 20 });
        const secretCiphertext = CryptoService.encryptTotpSecret(secret.base32, 1);

        const user = await prisma.user.create({
            data: {
                email,
                fullName: 'CP3 Lifecycle User',
                passwordHash,
                role: 'USER',
                status: 'ACTIVE',
                emailVerified: true,
                mfaEnabled: true,
                totpSecret: {
                    create: {
                        secretCiphertext,
                        keyVersion: 1,
                        enabled: true,
                        verifiedAt: new Date(),
                    },
                },
                enrollmentState: {
                    create: {
                        passwordEnrolled: true,
                        faceEnrolled: true,
                        voiceEnrolled: true,
                        recoveryConfigured: true,
                    },
                },
            },
        });
        createdUserIds.push(user.id);

        const now = Date.now();
        const authTimeSeconds = Math.floor((now - (options.lastAuthAgeSeconds ?? 0) * 1000) / 1000);
        const session = await prisma.authSession.create({
            data: {
                userId: user.id,
                ipAddress: '127.0.0.1',
                device: `${clientType} Device`,
                clientType,
                deviceId: `dev-${user.id.slice(0, 8)}`,
                deviceName: `${clientType} Workstation`,
                userAgent: 'CP3TestAgent/1.0',
                status: 'ACTIVE',
                trustState: 'TRUSTED',
                authMethod: 'PASSWORD_FACE_VOICE_TOTP',
                isSuccessful: true,
                isActive: true,
                expiresAt: new Date(now + 7 * 24 * 60 * 60 * 1000),
                lastAuthenticatedAt: new Date(authTimeSeconds * 1000),
                lastActivityAt: new Date(now),
                idleTimeoutSeconds: options.idleTimeoutSeconds ?? 1800,
            },
        });

        const issued = await RefreshTokenService.issueInitialRefreshToken({
            userId: user.id,
            sessionId: session.id,
            clientType,
            deviceId: session.deviceId || undefined,
            deviceName: session.deviceName || undefined,
            ipAddress: '127.0.0.1',
            userAgent: 'CP3TestAgent/1.0',
        });

        const accessToken = generateToken({
            id: user.id,
            userId: user.id,
            email: user.email,
            role: user.role,
            sessionId: session.id,
            assuranceLevel: 'HIGH',
            authTime: authTimeSeconds,
        });

        return {
            user,
            password,
            totpBase32: secret.base32,
            session,
            accessToken,
            refreshToken: issued.rawToken,
            familyId: issued.familyId,
        };
    };

    const parseSetCookies = (setCookieHeader: string | string[] | undefined): Record<string, string> => {
        const list = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : [];
        const map: Record<string, string> = {};
        for (const raw of list) {
            const pair = raw.split(';')[0];
            const idx = pair.indexOf('=');
            if (idx > 0) {
                map[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
            }
        }
        return map;
    };

    afterAll(async () => {
        if (createdUserIds.length > 0) {
            await prisma.emailOtpChallenge.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.webAuthnChallenge.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.recoveryCode.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.trustedDevice.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.refreshToken.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.livenessChallenge.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.auditLog.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.securityEvent.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.trustEvent.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.authSession.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.totpSecret.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.webAuthnCredential.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.enrollmentToken.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.enrollmentState.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.biometricProfile.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.behavioralProfile.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
        }
        await prisma.emailOtpChallenge.deleteMany({
            where: { recipientEmail: { startsWith: 'prereg-cp3-' } },
        });
    });

    describe('1. Refresh Token Rotation, Reuse Detection, Cookie/CSRF & Concurrency', () => {
        it('stores hashed-only refresh tokens, rotates tokens in DESKTOP mode, and preserves familyId', async () => {
            const ctx = await createActiveUserAndSession('DESKTOP');

            // Verify raw token is NEVER stored in DB
            const storedInitial = await prisma.refreshToken.findFirst({ where: { sessionId: ctx.session.id } });
            expect(storedInitial).toBeTruthy();
            expect(storedInitial!.tokenHash).not.toBe(ctx.refreshToken);
            expect(storedInitial!.tokenHash).toBe(CryptoService.hashToken(ctx.refreshToken));

            // Rotate once
            const res1 = await request(app)
                .post('/api/auth/refresh')
                .set('x-client-type', 'DESKTOP')
                .send({ refreshToken: ctx.refreshToken });

            expect(res1.status).toBe(200);
            expect(res1.body.accessToken).toBeTruthy();
            expect(res1.body.refreshToken).toBeTruthy();
            expect(res1.body.refreshToken).not.toBe(ctx.refreshToken);
            expect(res1.body.tokenTransport).toBe('BODY');

            const oldRow = await prisma.refreshToken.findUnique({ where: { id: storedInitial!.id } });
            const newRow = await prisma.refreshToken.findUnique({
                where: { tokenHash: CryptoService.hashToken(res1.body.refreshToken) },
            });
            expect(oldRow?.usedAt).toBeTruthy();
            expect(oldRow?.replacedById).toBe(newRow?.id);
            expect(newRow?.familyId).toBe(ctx.familyId);
        });

        it('detects refresh token reuse and revokes the entire token family and bound session', async () => {
            const ctx = await createActiveUserAndSession('DESKTOP');

            // Legitimate rotation R1 -> R2
            const r2Res = await request(app)
                .post('/api/auth/refresh')
                .set('x-client-type', 'DESKTOP')
                .send({ refreshToken: ctx.refreshToken });
            expect(r2Res.status).toBe(200);
            const r2 = r2Res.body.refreshToken;

            // Attacker replays R1 -> MUST fail AND revoke entire family + session (invalidating R2 too!)
            const replayRes = await request(app)
                .post('/api/auth/refresh')
                .set('x-client-type', 'DESKTOP')
                .send({ refreshToken: ctx.refreshToken });
            expect(replayRes.status).toBe(401);
            expect(replayRes.body.action).toBe('REAUTH_REQUIRED');

            // Legitimate successor R2 MUST now fail because entire family was revoked
            const r2AfterReuse = await request(app)
                .post('/api/auth/refresh')
                .set('x-client-type', 'DESKTOP')
                .send({ refreshToken: r2 });
            expect(r2AfterReuse.status).toBe(401);

            const sessionAfter = await prisma.authSession.findUnique({ where: { id: ctx.session.id } });
            expect(sessionAfter?.status).toBe('TERMINATED');
            expect(sessionAfter?.isActive).toBe(false);
            expect(sessionAfter?.revokedReason).toBe('REFRESH_TOKEN_REUSE_DETECTED');
        });

        it('prevents concurrent refresh requests from reusing the same token', async () => {
            const ctx = await createActiveUserAndSession('MOBILE');

            const [a, b] = await Promise.all([
                request(app).post('/api/auth/refresh').set('x-client-type', 'MOBILE').send({ refreshToken: ctx.refreshToken }),
                request(app).post('/api/auth/refresh').set('x-client-type', 'MOBILE').send({ refreshToken: ctx.refreshToken }),
            ]);

            const statuses = [a.status, b.status].sort();
            expect(statuses).toEqual([200, 401]);
        });

        it('rejects malformed, expired, revoked, and client-mismatched refresh tokens', async () => {
            const ctx = await createActiveUserAndSession('DESKTOP');

            const badFormat = await request(app)
                .post('/api/auth/refresh')
                .set('x-client-type', 'DESKTOP')
                .send({ refreshToken: 'short-bad' });
            expect(badFormat.status).toBe(401);

            // Client mismatch (DESKTOP token presented as MOBILE)
            const mismatch = await request(app)
                .post('/api/auth/refresh')
                .set('x-client-type', 'MOBILE')
                .send({ refreshToken: ctx.refreshToken });
            expect(mismatch.status).toBe(403);

            // Expired token
            await prisma.refreshToken.updateMany({
                where: { sessionId: ctx.session.id },
                data: { expiresAt: new Date(Date.now() - 1000) },
            });
            const expiredRes = await request(app)
                .post('/api/auth/refresh')
                .set('x-client-type', 'DESKTOP')
                .send({ refreshToken: ctx.refreshToken });
            expect(expiredRes.status).toBe(401);
        });

        it('enforces HttpOnly cookie + CSRF double-submit delivery for WEB clients', async () => {
            const ctx = await createActiveUserAndSession('DESKTOP');
            // Create a VOICE_VERIFIED challenge session for WEB login verification
            const chalSession = await prisma.authSession.create({
                data: {
                    userId: ctx.user.id,
                    ipAddress: '127.0.0.1',
                    device: 'Web Browser',
                    clientType: 'WEB',
                    status: 'VOICE_VERIFIED',
                    mfaRequired: true,
                    isActive: true,
                    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
                },
            });

            const code = speakeasy.totp({ secret: ctx.totpBase32, encoding: 'base32' });
            const loginVerify = await request(app)
                .post('/api/mfa/totp/verify-login')
                .set('x-session-id', chalSession.id)
                .set('x-client-type', 'WEB')
                .send({ userId: ctx.user.id, token: code });

            expect(loginVerify.status).toBe(200);
            // Raw refresh token MUST NOT be exposed in WEB JSON body
            expect(loginVerify.body.refreshToken).toBeUndefined();
            expect(loginVerify.body.tokenTransport).toBe('COOKIE');

            const cookies = parseSetCookies(loginVerify.headers['set-cookie']);
            expect(cookies.bs_refresh).toBeTruthy();
            expect(cookies.bs_csrf).toBeTruthy();

            // Missing CSRF header rejected
            const noCsrf = await request(app)
                .post('/api/auth/refresh')
                .set('x-client-type', 'WEB')
                .set('Cookie', [`bs_refresh=${cookies.bs_refresh}; bs_csrf=${cookies.bs_csrf}`])
                .send({});
            expect(noCsrf.status).toBe(403);

            // Valid cookie + CSRF succeeds and rotates cookies
            const validWebRefresh = await request(app)
                .post('/api/auth/refresh')
                .set('x-client-type', 'WEB')
                .set('x-csrf-token', cookies.bs_csrf)
                .set('Cookie', [`bs_refresh=${cookies.bs_refresh}; bs_csrf=${cookies.bs_csrf}`])
                .send({});
            expect(validWebRefresh.status).toBe(200);
            expect(validWebRefresh.body.refreshToken).toBeUndefined();
            expect(validWebRefresh.body.accessToken).toBeTruthy();
        });
    });

    describe('2. TOTP Anti-Replay, Rotation, and Authenticated Revocation', () => {
        it('rejects replaying the same TOTP code within the same 30s time step', async () => {
            const ctx = await createActiveUserAndSession('DESKTOP');
            const s1 = await prisma.authSession.create({
                data: {
                    userId: ctx.user.id,
                    ipAddress: '127.0.0.1',
                    device: 'CLI',
                    clientType: 'DESKTOP',
                    status: 'VOICE_VERIFIED',
                    isActive: true,
                    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
                },
            });
            const s2 = await prisma.authSession.create({
                data: {
                    userId: ctx.user.id,
                    ipAddress: '127.0.0.1',
                    device: 'CLI-2',
                    clientType: 'DESKTOP',
                    status: 'VOICE_VERIFIED',
                    isActive: true,
                    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
                },
            });

            const code = speakeasy.totp({ secret: ctx.totpBase32, encoding: 'base32' });
            const first = await request(app)
                .post('/api/mfa/totp/verify-login')
                .set('x-session-id', s1.id)
                .set('x-client-type', 'DESKTOP')
                .send({ token: code });
            expect(first.status).toBe(200);

            const replay = await request(app)
                .post('/api/mfa/totp/verify-login')
                .set('x-session-id', s2.id)
                .set('x-client-type', 'DESKTOP')
                .send({ token: code });
            expect(replay.status).toBe(401);
        });

        it('enforces recent authentication and rotates TOTP secret safely', async () => {
            const staleCtx = await createActiveUserAndSession('DESKTOP', { lastAuthAgeSeconds: 1200 });
            const freshAccess = staleCtx.accessToken;
            const code = speakeasy.totp({ secret: staleCtx.totpBase32, encoding: 'base32' });

            // Stale auth rejected with 403 STEP_UP_REQUIRED
            const staleRotate = await request(app)
                .post('/api/mfa/totp/rotate/options')
                .set('Authorization', `Bearer ${freshAccess}`)
                .send({ currentToken: code });
            expect(staleRotate.status).toBe(403);
            expect(staleRotate.body.action).toBe('STEP_UP_REQUIRED');

            // Fresh auth allows rotation options + verification
            const freshCtx = await createActiveUserAndSession('DESKTOP', { lastAuthAgeSeconds: 10 });
            const freshCode = speakeasy.totp({ secret: freshCtx.totpBase32, encoding: 'base32' });

            const optRes = await request(app)
                .post('/api/mfa/totp/rotate/options')
                .set('Authorization', `Bearer ${freshCtx.accessToken}`)
                .send({ currentToken: freshCode });
            expect(optRes.status).toBe(200);
            expect(optRes.body.rotationToken).toBeTruthy();

            // Decrypt sealed payload in test to sign the NEW secret's current code
            const decryptedPayload = JSON.parse(CryptoService.decryptSecret(optRes.body.rotationToken, 'totp'));
            const newTotpCode = speakeasy.totp({ secret: decryptedPayload.secretBase32, encoding: 'base32' });

            const verifyRotate = await request(app)
                .post('/api/mfa/totp/rotate/verify')
                .set('Authorization', `Bearer ${freshCtx.accessToken}`)
                .send({ rotationToken: optRes.body.rotationToken, newToken: newTotpCode });
            expect(verifyRotate.status).toBe(200);

            // Reusing same rotationToken must fail
            const replayRotate = await request(app)
                .post('/api/mfa/totp/rotate/verify')
                .set('Authorization', `Bearer ${freshCtx.accessToken}`)
                .send({ rotationToken: optRes.body.rotationToken, newToken: newTotpCode });
            expect(replayRotate.status).toBe(400);
        });
    });

    describe('3. Email OTP Rate Limits, Attempt Caps, Hashing & Enumeration Resistance', () => {
        it('generates hashed independent OTPs, resists enumeration, enforces cooldown and max attempts', async () => {
            let lastSentCode = '';
            const spy = jest.spyOn(EmailOtpService, 'sendTransport').mockImplementation(async (_email, code) => {
                lastSentCode = code;
            });

            try {
                const email = `prereg-cp3-${Date.now()}@example.com`;
                const sendRes = await request(app)
                    .post('/api/mfa/email/send-pre-reg')
                    .send({ email });
                expect(sendRes.status).toBe(200);
                expect(lastSentCode).toMatch(/^\d{6}$/);

                // Verify raw OTP is NOT stored in DB
                const dbRow = await prisma.emailOtpChallenge.findFirst({
                    where: { recipientEmail: email },
                    orderBy: { createdAt: 'desc' },
                });
                expect(dbRow).toBeTruthy();
                expect(dbRow!.codeHash).not.toBe(lastSentCode);

                // Resend within cooldown rejected with 429
                const cooldownRes = await request(app)
                    .post('/api/mfa/email/send-pre-reg')
                    .send({ email });
                expect(cooldownRes.status).toBe(429);

                // Wrong attempts (3 times) lock the challenge
                const wrong1 = await request(app).post('/api/mfa/email/verify-pre-reg').send({ email, code: '000001' });
                const wrong2 = await request(app).post('/api/mfa/email/verify-pre-reg').send({ email, code: '000002' });
                const wrong3 = await request(app).post('/api/mfa/email/verify-pre-reg').send({ email, code: '000003' });
                expect(wrong1.status).toBe(400);
                expect(wrong2.status).toBe(400);
                expect(wrong3.status).toBe(429);

                // Even the real code MUST fail once max attempts exceeded
                const afterLock = await request(app).post('/api/mfa/email/verify-pre-reg').send({ email, code: lastSentCode });
                expect(afterLock.status).toBe(400);

                // Pre-reg on existing email returns identical 200 shape (enumeration resistance)
                const existingCtx = await createActiveUserAndSession('DESKTOP');
                const enumRes = await request(app)
                    .post('/api/mfa/email/send-pre-reg')
                    .send({ email: existingCtx.user.email });
                expect(enumRes.status).toBe(200);
                expect(enumRes.body.message).toBe(sendRes.body.message);
            } finally {
                spy.mockRestore();
            }
        });
    });

    describe('4. Account Recovery Codes & Session/Device Management', () => {
        it('generates hashed single-use recovery codes, prevents silent bypass, and forces MFA re-enrollment', async () => {
            const ctx = await createActiveUserAndSession('DESKTOP', { lastAuthAgeSeconds: 10 });

            const gen1 = await request(app)
                .post('/api/mfa/recovery/generate')
                .set('Authorization', `Bearer ${ctx.accessToken}`)
                .send({});
            expect(gen1.status).toBe(200);
            expect(gen1.body.codes).toHaveLength(10);

            // Regenerating invalidates prior batch
            const gen2 = await request(app)
                .post('/api/mfa/recovery/generate')
                .set('Authorization', `Bearer ${ctx.accessToken}`)
                .send({});
            expect(gen2.status).toBe(200);

            const statusRes = await request(app)
                .get('/api/mfa/recovery/status')
                .set('Authorization', `Bearer ${ctx.accessToken}`);
            expect(statusRes.status).toBe(200);
            expect(statusRes.body.remainingCount).toBe(10);

            // Create challenge session after password check
            const chal = await prisma.authSession.create({
                data: {
                    userId: ctx.user.id,
                    ipAddress: '127.0.0.1',
                    device: 'Recovery',
                    status: 'CHALLENGE_REQUIRED',
                    isActive: true,
                    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
                },
            });

            // Old batch code rejected
            const oldCodeTry = await request(app)
                .post('/api/mfa/recovery/verify')
                .set('x-session-id', chal.id)
                .send({ code: gen1.body.codes[0] });
            expect(oldCodeTry.status).toBe(400);

            // Current code succeeds: NO accessToken granted directly; issues MFA_RECOVERY enrollmentToken + revokes prior sessions
            const recOk = await request(app)
                .post('/api/mfa/recovery/verify')
                .set('x-session-id', chal.id)
                .send({ code: gen2.body.codes[0] });
            expect(recOk.status).toBe(200);
            expect(recOk.body.accessToken).toBeUndefined();
            expect(recOk.body.requiresMfaReenrollment).toBe(true);
            expect(recOk.body.enrollmentToken).toBeTruthy();

            // Prior ACTIVE accessToken must now fail (session revoked during recovery)
            const oldJwtAfterRecovery = await request(app)
                .get('/api/auth/me')
                .set('Authorization', `Bearer ${ctx.accessToken}`);
            expect(oldJwtAfterRecovery.status).toBe(403);

            // Reusing the same recovery code fails (even if a new challenge session existed)
            const directVerifyRetry = await RecoveryService.consumeRecoveryCodeForReset({
                userId: ctx.user.id,
                sessionId: chal.id,
                code: gen2.body.codes[0],
                ipAddress: '127.0.0.1',
            }).catch((e) => e);
            expect(directVerifyRetry.statusCode).toBe(400);
        });

        it('supports session listing, selective revocation, revoke-others, logout-all, and idle timeout', async () => {
            const s1 = await createActiveUserAndSession('DESKTOP');
            const s2 = await prisma.authSession.create({
                data: {
                    userId: s1.user.id,
                    ipAddress: '127.0.0.2',
                    device: 'Mobile App',
                    clientType: 'MOBILE',
                    status: 'ACTIVE',
                    isActive: true,
                    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
                    lastAuthenticatedAt: new Date(),
                    lastActivityAt: new Date(),
                },
            });
            const s2Refresh = await RefreshTokenService.issueInitialRefreshToken({
                userId: s1.user.id,
                sessionId: s2.id,
                clientType: 'MOBILE',
                ipAddress: '127.0.0.2',
            });

            // List sessions shows both
            const listRes = await request(app)
                .get('/api/auth/sessions')
                .set('Authorization', `Bearer ${s1.accessToken}`);
            expect(listRes.status).toBe(200);
            expect(listRes.body.sessions.length).toBeGreaterThanOrEqual(2);

            // Revoke-others leaves current session active, kills s2 and its refresh token
            const revokeOthersRes = await request(app)
                .post('/api/auth/sessions/revoke-others')
                .set('Authorization', `Bearer ${s1.accessToken}`);
            expect(revokeOthersRes.status).toBe(200);

            const s2RefreshCheck = await request(app)
                .post('/api/auth/refresh')
                .set('x-client-type', 'MOBILE')
                .send({ refreshToken: s2Refresh.rawToken });
            expect(s2RefreshCheck.status).toBe(401);

            const s1StillWorks = await request(app)
                .get('/api/auth/me')
                .set('Authorization', `Bearer ${s1.accessToken}`);
            expect(s1StillWorks.status).toBe(200);

            // Global logout kills s1 too
            const logoutAllRes = await request(app)
                .post('/api/auth/logout-all')
                .set('Authorization', `Bearer ${s1.accessToken}`);
            expect(logoutAllRes.status).toBe(200);

            const s1AfterLogoutAll = await request(app)
                .get('/api/auth/me')
                .set('Authorization', `Bearer ${s1.accessToken}`);
            expect(s1AfterLogoutAll.status).toBe(403);

            // Idle timeout enforcement
            const idleCtx = await createActiveUserAndSession('DESKTOP', { idleTimeoutSeconds: 60 });
            await prisma.authSession.update({
                where: { id: idleCtx.session.id },
                data: { lastActivityAt: new Date(Date.now() - 120 * 1000) },
            });
            const idleRes = await request(app)
                .get('/api/auth/me')
                .set('Authorization', `Bearer ${idleCtx.accessToken}`);
            expect(idleRes.status).toBe(401);
        });
    });
});
