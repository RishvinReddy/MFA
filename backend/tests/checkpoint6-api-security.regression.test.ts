if (!process.env.DATABASE_URL) process.env.DATABASE_URL = 'file:./prisma/test_cp6_security.db';
if (!process.env.JWT_SECRET) process.env.JWT_SECRET = 'test_jwt_secret_0123456789abcdef0123456789abcdef';
if (!process.env.REFRESH_SECRET) process.env.REFRESH_SECRET = 'test_refresh_secret_0123456789abcdef0123456789';
if (!process.env.MASTER_KEY_HEX) process.env.MASTER_KEY_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
if (!process.env.BIOMETRIC_KEY) process.env.BIOMETRIC_KEY = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
if (!process.env.BIOMETRIC_SERVICE_URL) process.env.BIOMETRIC_SERVICE_URL = 'http://127.0.0.1:5000';
if (!process.env.BIOMETRIC_API_KEY) process.env.BIOMETRIC_API_KEY = 'test_biometric_key_0123456789';

import request from 'supertest';
import speakeasy from 'speakeasy';
import app from '../src/index';
import prisma from '../src/prisma';
import { generateToken } from '../src/authUtils';
import { CryptoService } from '../src/services/crypto.service';

describe('Checkpoint 6C: Complete API Security & Privilege Regression Suite', () => {
    const userIds: string[] = [];
    let primaryAdminId: string;
    let primaryAdminSessionId: string;
    let secondaryAdminId: string;
    let secondaryAdminToken: string;
    let regularUserId: string;
    let regularUserToken: string;
    let victimUserId: string;
    let victimSessionId: string;
    let victimDeviceId: string;

    beforeAll(async () => {
        const suffix = Date.now();
        const pwHash = await CryptoService.hashPassword('StrongPassword!6C');

        const primaryAdmin = await prisma.user.create({
            data: { email: `cp6_primary_${suffix}@example.com`, passwordHash: pwHash, role: 'PRIMARY_ADMIN', status: 'ACTIVE' },
        });
        primaryAdminId = primaryAdmin.id;
        userIds.push(primaryAdminId);

        const primarySess = await prisma.authSession.create({
            data: {
                userId: primaryAdminId,
                ipAddress: '127.0.0.1',
                device: 'Test-Primary',
                status: 'ACTIVE',
                isActive: true,
                trustState: 'TRUSTED',
                expiresAt: new Date(Date.now() + 3600_000),
                refreshTokenHash: 'sensitive_sha256_hash_must_never_leak',
            },
        });
        primaryAdminSessionId = primarySess.id;

        const secondaryAdmin = await prisma.user.create({
            data: { email: `cp6_admin_${suffix}@example.com`, passwordHash: pwHash, role: 'ADMIN', status: 'ACTIVE' },
        });
        secondaryAdminId = secondaryAdmin.id;
        userIds.push(secondaryAdminId);

        const secondarySess = await prisma.authSession.create({
            data: {
                userId: secondaryAdminId,
                ipAddress: '127.0.0.1',
                device: 'Test-Admin',
                status: 'ACTIVE',
                isActive: true,
                trustState: 'TRUSTED',
                expiresAt: new Date(Date.now() + 3600_000),
            },
        });
        secondaryAdminToken = generateToken({
            id: secondaryAdminId,
            email: secondaryAdmin.email,
            role: 'ADMIN',
            sessionId: secondarySess.id,
            assuranceLevel: 'HIGH',
            authTime: Math.floor(Date.now() / 1000),
        });

        const regularUser = await prisma.user.create({
            data: { email: `cp6_user_${suffix}@example.com`, passwordHash: pwHash, role: 'USER', status: 'ACTIVE' },
        });
        regularUserId = regularUser.id;
        userIds.push(regularUserId);

        const regularSess = await prisma.authSession.create({
            data: {
                userId: regularUserId,
                ipAddress: '127.0.0.1',
                device: 'Test-User',
                status: 'ACTIVE',
                isActive: true,
                trustState: 'TRUSTED',
                expiresAt: new Date(Date.now() + 3600_000),
            },
        });
        regularUserToken = generateToken({
            id: regularUserId,
            email: regularUser.email,
            role: 'USER',
            sessionId: regularSess.id,
            assuranceLevel: 'HIGH',
            authTime: Math.floor(Date.now() / 1000),
        });

        const victimUser = await prisma.user.create({
            data: { email: `cp6_victim_${suffix}@example.com`, passwordHash: pwHash, role: 'USER', status: 'ACTIVE' },
        });
        victimUserId = victimUser.id;
        userIds.push(victimUserId);

        const victimSess = await prisma.authSession.create({
            data: {
                userId: victimUserId,
                ipAddress: '127.0.0.1',
                device: 'Test-Victim',
                status: 'ACTIVE',
                isActive: true,
                trustState: 'TRUSTED',
                expiresAt: new Date(Date.now() + 3600_000),
                refreshTokenHash: 'victim_hash_must_not_expose',
            },
        });
        victimSessionId = victimSess.id;

        const victimDevice = await prisma.trustedDevice.create({
            data: {
                userId: victimUserId,
                deviceHash: `fp_${suffix}`,
                deviceName: 'Victim Laptop',
                clientType: 'DESKTOP',
            },
        });
        victimDeviceId = victimDevice.id;
    });

    afterAll(async () => {
        for (const id of userIds) {
            await prisma.totpSecret.deleteMany({ where: { userId: id } }).catch(() => {});
            await prisma.trustedDevice.deleteMany({ where: { userId: id } }).catch(() => {});
            await prisma.refreshToken.deleteMany({ where: { userId: id } }).catch(() => {});
            await prisma.authSession.deleteMany({ where: { userId: id } }).catch(() => {});
            await prisma.auditLog.deleteMany({ where: { userId: id } }).catch(() => {});
            await prisma.user.delete({ where: { id } }).catch(() => {});
        }
        await prisma.$disconnect();
    });

    it('blocks non-PRIMARY_ADMIN from disabling, force-logging out, resetting MFA, or revoking sessions of PRIMARY_ADMIN', async () => {
        const resDisable = await request(app)
            .patch(`/api/admin/user/${primaryAdminId}/disable`)
            .set('Authorization', `Bearer ${secondaryAdminToken}`)
            .send();
        expect(resDisable.status).toBe(403);

        const resForceLogout = await request(app)
            .post(`/api/admin/user/${primaryAdminId}/force-logout`)
            .set('Authorization', `Bearer ${secondaryAdminToken}`)
            .send();
        expect(resForceLogout.status).toBe(403);

        const resResetMfa = await request(app)
            .post(`/api/admin/user/${primaryAdminId}/reset-mfa`)
            .set('Authorization', `Bearer ${secondaryAdminToken}`)
            .send();
        expect(resResetMfa.status).toBe(403);

        const resRevokeSession = await request(app)
            .delete(`/api/admin/session/${primaryAdminSessionId}`)
            .set('Authorization', `Bearer ${secondaryAdminToken}`);
        expect(resRevokeSession.status).toBe(403);

        const primaryStillActive = await prisma.user.findUnique({ where: { id: primaryAdminId } });
        expect(primaryStillActive?.status).toBe('ACTIVE');
    });

    it('returns clean 404 on unknown target user/session and supports bodyless disable request for standard USER', async () => {
        const missingUserRes = await request(app)
            .patch('/api/admin/user/nonexistent-user-id-999/disable')
            .set('Authorization', `Bearer ${secondaryAdminToken}`);
        expect(missingUserRes.status).toBe(404);

        const missingSessRes = await request(app)
            .delete('/api/admin/session/nonexistent-session-id-999')
            .set('Authorization', `Bearer ${secondaryAdminToken}`);
        expect(missingSessRes.status).toBe(404);

        const disableVictimRes = await request(app)
            .patch(`/api/admin/user/${victimUserId}/disable`)
            .set('Authorization', `Bearer ${secondaryAdminToken}`);
        expect(disableVictimRes.status).toBe(200);

        const enableVictimRes = await request(app)
            .patch(`/api/admin/user/${victimUserId}/enable`)
            .set('Authorization', `Bearer ${secondaryAdminToken}`);
        expect(enableVictimRes.status).toBe(200);
    });

    it('never leaks refreshTokenHash in GET /api/admin/sessions', async () => {
        const res = await request(app)
            .get('/api/admin/sessions')
            .set('Authorization', `Bearer ${secondaryAdminToken}`);
        expect(res.status).toBe(200);
        const bodyJson = JSON.stringify(res.body);
        expect(bodyJson).not.toContain('refreshTokenHash');
        expect(bodyJson).not.toContain('sensitive_sha256_hash_must_never_leak');
    });

    it('blocks vertical privilege escalation for USER on admin routes and registration role spoofing', async () => {
        const adminRes = await request(app)
            .get('/api/admin/users')
            .set('Authorization', `Bearer ${regularUserToken}`);
        expect(adminRes.status).toBe(403);

        const escalateReg = await request(app)
            .post('/api/auth/register')
            .send({ email: `spoof_${Date.now()}@example.com`, password: 'StrongPassword!123', role: 'PRIMARY_ADMIN' });
        expect(escalateReg.status).toBe(403);
    });

    it('blocks horizontal IDOR across user session and device revocation endpoints', async () => {
        const sessIdor = await request(app)
            .delete(`/api/auth/sessions/${victimSessionId}`)
            .set('Authorization', `Bearer ${regularUserToken}`);
        expect(sessIdor.status).toBe(404);

        const devIdor = await request(app)
            .delete(`/api/auth/devices/${victimDeviceId}`)
            .set('Authorization', `Bearer ${regularUserToken}`);
        expect(devIdor.status).toBe(404);

        const victimDevStillThere = await prisma.trustedDevice.findUnique({ where: { id: victimDeviceId } });
        expect(victimDevStillThere?.revokedAt).toBeNull();
    });

    it('rejects verifyLoginTotp when TOTP secret has been revoked', async () => {
        const secret = speakeasy.generateSecret({ length: 20 });
        await prisma.totpSecret.upsert({
            where: { userId: regularUserId },
            update: {
                secretCiphertext: CryptoService.encryptTotpSecret(secret.base32, 1),
                enabled: false,
                revokedAt: new Date(),
            },
            create: {
                userId: regularUserId,
                secretCiphertext: CryptoService.encryptTotpSecret(secret.base32, 1),
                enabled: false,
                revokedAt: new Date(),
            },
        });

        const challengeSess = await prisma.authSession.create({
            data: {
                userId: regularUserId,
                ipAddress: '127.0.0.1',
                device: 'Test-Challenge',
                status: 'VOICE_VERIFIED',
                isActive: true,
                expiresAt: new Date(Date.now() + 600_000),
            },
        });

        const res = await request(app)
            .post('/api/mfa/totp/verify-login')
            .set('x-session-id', challengeSess.id)
            .send({ token: speakeasy.totp({ secret: secret.base32, encoding: 'base32' }) });
        expect(res.status).toBe(400);
        expect(res.body.message).toMatch(/revoked|not set up/i);
    });
});
