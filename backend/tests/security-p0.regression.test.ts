import request from 'supertest';
import jwt from 'jsonwebtoken';
import speakeasy from 'speakeasy';
import app from '../src/index';
import prisma from '../src/prisma';
import { generateToken } from '../src/authUtils';
import { CryptoService } from '../src/services/crypto.service';
import { EmailOtpService } from '../src/services/emailOtp.service';

describe('P0 Security Regression Suite', () => {
    const createdUserIds: string[] = [];

    const createTestUserWithSession = async (
        role: 'USER' | 'ADMIN' | 'PRIMARY_ADMIN',
        options: {
            userStatus?: 'ACTIVE' | 'DISABLED' | 'LOCKED' | 'ENROLLMENT_REQUIRED';
            sessionStatus?: string;
            isActive?: boolean;
            revokedAt?: Date | null;
            expiresAt?: Date;
        } = {}
    ) => {
        const email = `p0-${role.toLowerCase()}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@example.com`;
        const passwordHash = await CryptoService.hashPassword('StrongPass123!');
        const secret = speakeasy.generateSecret({ length: 20 });
        const secretCiphertext = CryptoService.encryptTotpSecret(secret.base32, 1);

        const user = await prisma.user.create({
            data: {
                email,
                fullName: `P0 ${role}`,
                passwordHash,
                role,
                status: options.userStatus ?? 'ACTIVE',
                emailVerified: true,
                mfaEnabled: true,
                totpSecret: {
                    create: {
                        secretCiphertext,
                        keyVersion: 1,
                    },
                },
            },
        });
        createdUserIds.push(user.id);

        const session = await prisma.authSession.create({
            data: {
                userId: user.id,
                ipAddress: '127.0.0.1',
                device: 'jest-p0',
                status: options.sessionStatus ?? 'ACTIVE',
                isActive: options.isActive ?? true,
                isSuccessful: true,
                revokedAt: options.revokedAt ?? null,
                expiresAt: options.expiresAt ?? new Date(Date.now() + 3600 * 1000),
                lastAuthenticatedAt: new Date(),
            },
        });

        const token = generateToken({
            id: user.id,
            email: user.email,
            role: user.role,
            sessionId: session.id,
        });

        return { user, session, token, totpBase32: secret.base32 };
    };

    afterAll(async () => {
        if (createdUserIds.length > 0) {
            await prisma.auditLog.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.trustEvent.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.securityEvent.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.livenessChallenge.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.emailOtpChallenge.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.trustedDevice.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.recoveryCode.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.refreshToken.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.authSession.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.totpSecret.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.enrollmentToken.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.enrollmentState.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.biometricProfile.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
        }
    });

    describe('1. Privilege Escalation & Registration Controls', () => {
        it('assigns USER role on anonymous public registration and keeps account in ENROLLMENT_REQUIRED', async () => {
            const email = `pub-reg-${Date.now()}@example.com`;
            const res = await request(app)
                .post('/api/auth/register')
                .send({
                    email,
                    password: 'StrongPass123!',
                    fullName: 'Public User',
                });

            expect(res.status).toBe(201);
            expect(res.body.role).toBe('USER');
            createdUserIds.push(res.body.userId);

            const dbUser = await prisma.user.findUnique({ where: { id: res.body.userId } });
            expect(dbUser?.role).toBe('USER');
            expect(dbUser?.status).toBe('ENROLLMENT_REQUIRED');
            expect(dbUser?.emailVerified).toBe(false);
        });

        it('rejects client-supplied PRIMARY_ADMIN or ADMIN role in public registration', async () => {
            for (const attemptedRole of ['PRIMARY_ADMIN', 'ADMIN', 'USER']) {
                const email = `esc-${attemptedRole.toLowerCase()}-${Date.now()}@example.com`;
                const res = await request(app)
                    .post('/api/auth/register')
                    .send({
                        email,
                        password: 'StrongPass123!',
                        role: attemptedRole,
                    });

                expect([400, 403]).toContain(res.status);
                const dbUser = await prisma.user.findUnique({ where: { email } });
                expect(dbUser).toBeNull();
            }
        });

        it('prevents non-PRIMARY_ADMIN (standard ADMIN or USER) from creating ADMIN or PRIMARY_ADMIN users', async () => {
            const regularAdmin = await createTestUserWithSession('ADMIN');
            const regularUser = await createTestUserWithSession('USER');

            const userAttempt = await request(app)
                .post('/api/admin/users')
                .set('Authorization', `Bearer ${regularUser.token}`)
                .send({ email: `fail1-${Date.now()}@example.com`, role: 'USER' });
            expect(userAttempt.status).toBe(403);

            const adminCreatePrimary = await request(app)
                .post('/api/admin/users')
                .set('Authorization', `Bearer ${regularAdmin.token}`)
                .send({ email: `fail2-${Date.now()}@example.com`, role: 'PRIMARY_ADMIN' });
            expect(adminCreatePrimary.status).toBe(403);

            const adminCreateAdmin = await request(app)
                .post('/api/admin/users')
                .set('Authorization', `Bearer ${regularAdmin.token}`)
                .send({ email: `fail3-${Date.now()}@example.com`, role: 'ADMIN' });
            expect(adminCreateAdmin.status).toBe(403);
        });
    });

    describe('2. Authentication Middleware, JWT Validation & Session Enforcement', () => {
        it('rejects standalone x-session-id without Bearer JWT on protected routes', async () => {
            const { session } = await createTestUserWithSession('PRIMARY_ADMIN');

            const meRes = await request(app).get('/api/auth/me').set('x-session-id', session.id);
            expect(meRes.status).toBe(401);

            const adminRes = await request(app).get('/api/admin/overview').set('x-session-id', session.id);
            expect(adminRes.status).toBe(401);

            const vaultRes = await request(app).post('/api/vault/decrypt').set('x-session-id', session.id).send({ documentId: 'doc-1' });
            expect(vaultRes.status).toBe(401);
        });

        it('rejects enrollment tokens on standard authenticated routes', async () => {
            const regRes = await request(app)
                .post('/api/auth/register')
                .send({ email: `enr-scope-${Date.now()}@example.com`, password: 'StrongPass123!' });
            expect(regRes.status).toBe(201);
            createdUserIds.push(regRes.body.userId);

            const meRes = await request(app)
                .get('/api/auth/me')
                .set('x-enrollment-token', regRes.body.enrollmentToken);
            expect(meRes.status).toBe(401);

            const statsRes = await request(app)
                .get('/api/biometric/stats')
                .set('x-enrollment-token', regRes.body.enrollmentToken);
            expect(statsRes.status).toBe(401);
        });

        it('rejects expired JWTs, wrong-secret JWTs, and alg=none tokens', async () => {
            const { user, session } = await createTestUserWithSession('USER');

            const expiredToken = jwt.sign(
                { id: user.id, email: user.email, role: user.role, sessionId: session.id },
                process.env.JWT_SECRET!,
                { expiresIn: '-10s', algorithm: 'HS256', issuer: 'bioshield-mfa', audience: 'bioshield-clients' }
            );
            const expiredRes = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${expiredToken}`);
            expect(expiredRes.status).toBe(401);

            const wrongSecretToken = jwt.sign(
                { id: user.id, email: user.email, role: user.role, sessionId: session.id },
                'wrong-secret-000000000000000000000',
                { expiresIn: '15m', algorithm: 'HS256', issuer: 'bioshield-mfa', audience: 'bioshield-clients' }
            );
            const wrongRes = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${wrongSecretToken}`);
            expect(wrongRes.status).toBe(401);

            const headerB64 = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
            const payloadB64 = Buffer.from(JSON.stringify({ id: user.id, sessionId: session.id })).toString('base64url');
            const algNoneRes = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${headerB64}.${payloadB64}.`);
            expect(algNoneRes.status).toBe(401);
        });

        it('rejects revoked sessions, expired DB sessions, and disabled accounts even with valid JWT', async () => {
            const revoked = await createTestUserWithSession('USER', { revokedAt: new Date(), isActive: false, sessionStatus: 'TERMINATED' });
            expect((await request(app).get('/api/auth/me').set('Authorization', `Bearer ${revoked.token}`)).status).toBe(403);

            const expiredDb = await createTestUserWithSession('USER', { expiresAt: new Date(Date.now() - 1000) });
            expect((await request(app).get('/api/auth/me').set('Authorization', `Bearer ${expiredDb.token}`)).status).toBe(401);

            const disabled = await createTestUserWithSession('USER', { userStatus: 'DISABLED' });
            expect((await request(app).get('/api/auth/me').set('Authorization', `Bearer ${disabled.token}`)).status).toBe(403);

            const challengeOnly = await createTestUserWithSession('USER', { sessionStatus: 'CHALLENGE_REQUIRED' });
            expect((await request(app).get('/api/auth/me').set('Authorization', `Bearer ${challengeOnly.token}`)).status).toBe(403);
        });
    });

    describe('3. TOTP Authenticated Encryption & Cryptographic Integrity', () => {
        it('stores TOTP secrets only as authenticated AES-256-GCM ciphertext and verifies OTPs', async () => {
            const { user, totpBase32 } = await createTestUserWithSession('USER');
            const record = await prisma.totpSecret.findUnique({ where: { userId: user.id } });

            expect(record).toBeTruthy();
            expect(record!.secretCiphertext.startsWith('v2:gcm:1:')).toBe(true);
            expect(record!.secretCiphertext).not.toContain(totpBase32);
            expect((record as any).secret).toBeUndefined();

            const decrypted = CryptoService.decryptTotpSecret(record!.secretCiphertext);
            expect(decrypted).toBe(totpBase32);

            // Unique nonce check across repeated encryptions
            const encA = CryptoService.encryptTotpSecret(totpBase32);
            const encB = CryptoService.encryptTotpSecret(totpBase32);
            expect(encA).not.toBe(encB);

            // Tamper detection check
            const tampered = encA.slice(0, -4) + '0000';
            expect(() => CryptoService.decryptTotpSecret(tampered)).toThrow();
        });

        it('verifies login TOTP using encrypted TotpSecret without KMS_SECRET and verifies independent Email OTP with cross-user IDOR blocked', async () => {
            const userA = await createTestUserWithSession('USER', { sessionStatus: 'VOICE_VERIFIED' });
            const userB = await createTestUserWithSession('USER', { sessionStatus: 'CHALLENGE_REQUIRED' });

            await prisma.user.update({ where: { id: userA.user.id }, data: { emailVerified: false } });
            const totpCode = speakeasy.totp({ secret: userA.totpBase32, encoding: 'base32' });

            let capturedEmailOtp = '';
            const transportSpy = jest
                .spyOn(EmailOtpService, 'sendTransport')
                .mockImplementation(async (_email, otp) => {
                    capturedEmailOtp = otp;
                });

            // Cross-user IDOR on verify-email rejected
            const idorRes = await request(app)
                .post('/api/mfa/verify-email')
                .set('x-session-id', userB.session.id)
                .send({ userId: userA.user.id, token: '000000' });
            expect(idorRes.status).toBe(403);

            // Legitimate independent Email OTP issue + verify succeeds
            const sendRes = await request(app)
                .post('/api/mfa/send-email-code')
                .set('x-session-id', userA.session.id)
                .send({ userId: userA.user.id });
            expect(sendRes.status).toBe(200);
            expect(capturedEmailOtp).toMatch(/^\d{6}$/);

            const okEmailRes = await request(app)
                .post('/api/mfa/verify-email')
                .set('x-session-id', userA.session.id)
                .send({ userId: userA.user.id, token: capturedEmailOtp });
            expect(okEmailRes.status).toBe(200);
            expect(okEmailRes.body.success).toBe(true);
            transportSpy.mockRestore();

            // TOTP login verifies decrypted AES-GCM secret without KMS_SECRET
            const totpRes = await request(app)
                .post('/api/mfa/totp/verify-login')
                .set('x-session-id', userA.session.id)
                .send({ userId: userA.user.id, token: totpCode });
            expect(totpRes.status).toBe(200);
            expect(totpRes.body.accessToken).toBeTruthy();
        });
    });

    describe('4. Diagnostics, Biometric Stats & AI Endpoint Protection', () => {
        it('denies anonymous access to system diagnostics, biometric stats, and AI chat', async () => {
            expect((await request(app).get('/api/system-boot')).status).toBe(401);
            expect((await request(app).get('/api/system-persistence')).status).toBe(401);
            expect((await request(app).get('/api/biometric/stats')).status).toBe(401);
            expect((await request(app).post('/api/ai/chat').send({ message: 'hi' })).status).toBe(401);
        });

        it('denies standard USER access to admin diagnostics and biometric stats, allows ADMIN', async () => {
            const stdUser = await createTestUserWithSession('USER');
            const adminUser = await createTestUserWithSession('ADMIN');

            expect((await request(app).get('/api/system-boot').set('Authorization', `Bearer ${stdUser.token}`)).status).toBe(403);
            expect((await request(app).get('/api/system-persistence').set('Authorization', `Bearer ${stdUser.token}`)).status).toBe(403);
            expect((await request(app).get('/api/biometric/stats').set('Authorization', `Bearer ${stdUser.token}`)).status).toBe(403);

            const statsRes = await request(app).get('/api/biometric/stats').set('Authorization', `Bearer ${adminUser.token}`);
            expect(statsRes.status).toBe(200);
            expect(statsRes.body.success).toBe(true);
        });
    });
});
