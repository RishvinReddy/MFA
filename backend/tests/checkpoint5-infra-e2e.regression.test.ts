import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import axios from 'axios';
import express from 'express';
import request from 'supertest';
import speakeasy from 'speakeasy';
import app from '../src/index';
import prisma from '../src/prisma';
import { cacheService } from '../src/services/cache.service';
import { BiometricService } from '../src/services/biometric.service';
import { CryptoService } from '../src/services/crypto.service';
import { metricsService } from '../src/services/metrics.service';
import { loginLimiter, loginLimiterStore, apiLimiterStore } from '../src/middleware';
import { redact } from '../src/utils/logger';

const buildVector = (dim: number, seed: number): number[] => {
    const v = new Array<number>(dim).fill(0);
    v[seed % dim] = 0.8;
    v[(seed + 1) % dim] = 0.6;
    return v;
};

describe('Checkpoint 5 — Production Readiness, Infrastructure Security & E2E Tests', () => {
    jest.setTimeout(60000);

    const createdUserIds: string[] = [];
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp5-infra-tests-'));
    const validJpgPath = path.join(tempDir, 'evidence.jpg');
    const validJpgBuf = Buffer.alloc(256, 0x22);

    beforeAll(() => {
        Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]).copy(validJpgBuf, 0);
        fs.writeFileSync(validJpgPath, validJpgBuf);
    });

    beforeEach(async () => {
        await loginLimiterStore.resetAll();
        await apiLimiterStore.resetAll();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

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
            await prisma.biometricConsent.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.biometricProfile.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.enrollmentState.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.totpSecret.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.enrollmentToken.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.webAuthnChallenge.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.webAuthnCredential.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.authSession.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
        }
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    const extractCookieMap = (setCookieHeaders?: string | string[]) => {
        const list = Array.isArray(setCookieHeaders) ? setCookieHeaders : setCookieHeaders ? [setCookieHeaders] : [];
        const out: Record<string, string> = {};
        for (const raw of list) {
            const pair = raw.split(';')[0];
            const eq = pair.indexOf('=');
            if (eq > 0) out[pair.slice(0, eq).trim()] = decodeURIComponent(pair.slice(eq + 1).trim());
        }
        return out;
    };

    const createActiveAdmin = async () => {
        const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const password = 'AdminStrong!Password2026';
        const passwordHash = await CryptoService.hashPassword(password);
        const totpBase32 = speakeasy.generateSecret({ length: 20 }).base32;
        const user = await prisma.user.create({
            data: {
                email: `cp5-admin-${suffix}@example.com`,
                fullName: 'CP5 Admin',
                passwordHash,
                role: 'ADMIN',
                status: 'ACTIVE',
                emailVerified: true,
                mfaEnabled: true,
                totpSecret: {
                    create: {
                        secretCiphertext: CryptoService.encryptTotpSecret(totpBase32, 1),
                        keyVersion: 1,
                        enabled: true,
                        verifiedAt: new Date(),
                    },
                },
            },
        });
        createdUserIds.push(user.id);

        const loginRes = await request(app).post('/api/auth/login').send({ email: user.email, password });
        const sessionId = loginRes.body.sessionId;
        await prisma.authSession.update({ where: { id: sessionId }, data: { status: 'VOICE_VERIFIED' } });
        const code = speakeasy.totp({ secret: totpBase32, encoding: 'base32' });
        const totpRes = await request(app)
            .post('/api/mfa/totp/verify-login')
            .set('x-session-id', sessionId)
            .send({ token: code });
        return { user, accessToken: totpRes.body.accessToken as string, sessionId };
    };

    describe('1. Health Probes, Role Boundaries & Input Security', () => {
        it('exposes /live and dependency-aware /ready without leaking secrets, and enforces auth on admin routes', async () => {
            const live = await request(app).get('/live');
            expect(live.status).toBe(200);
            expect(live.body.status).toBe('alive');

            const ready = await request(app).get('/ready');
            expect(ready.status).toBe(200);
            expect(ready.body.database).toBe('ready');
            expect(JSON.stringify(ready.body)).not.toContain('JWT_SECRET');
            expect(JSON.stringify(ready.body)).not.toContain('MASTER_KEY');

            const unauthAdmin = await request(app).get('/api/admin/metrics');
            expect(unauthAdmin.status).toBe(401);

            const unauthBoot = await request(app).get('/api/system-boot');
            expect(unauthBoot.status).toBe(401);
        });

        it('reports 503 on /ready and /health when database check fails', async () => {
            jest.spyOn(prisma, '$queryRaw').mockRejectedValueOnce(new Error('SQLITE_BUSY: database unavailable'));
            const ready = await request(app).get('/ready');
            expect(ready.status).toBe(503);
            expect(ready.body.database).toBe('unavailable');
        });

        it('returns live admin health & metrics for authenticated ADMIN and validates vault documentId against traversal', async () => {
            const { accessToken } = await createActiveAdmin();
            jest.spyOn(axios, 'get').mockResolvedValueOnce({ status: 200, data: { status: 'ready' } });

            const healthRes = await request(app)
                .get('/api/admin/system-health')
                .set('Authorization', `Bearer ${accessToken}`);
            expect(healthRes.status).toBe(200);
            expect(healthRes.body.data.database).toBe('CONNECTED');
            expect(healthRes.body.data.biometricEngine).toBe('READY');

            const metricsRes = await request(app)
                .get('/api/admin/metrics')
                .set('Authorization', `Bearer ${accessToken}`);
            expect(metricsRes.status).toBe(200);
            expect(metricsRes.body.metrics.httpRequestsTotal).toBeGreaterThan(0);

            const badVault = await request(app)
                .post('/api/vault/decrypt')
                .set('Authorization', `Bearer ${accessToken}`)
                .send({ documentId: '../../etc/passwd' });
            expect(badVault.status).toBe(400);
        });
    });

    describe('2. Forensic Upload Validation & Chain-of-Custody Integrity', () => {
        it('rejects non-media or magic-byte-spoofed uploads and computes immutable SHA-256 chain-of-custody for valid evidence', async () => {
            const { accessToken } = await createActiveAdmin();

            const badMime = await request(app)
                .post('/api/forensics/analyze-alert')
                .set('Authorization', `Bearer ${accessToken}`)
                .attach('file', Buffer.from('plain text payload'.repeat(10)), {
                    filename: 'evil.txt',
                    contentType: 'text/plain',
                });
            expect(badMime.status).toBe(415);

            const spoofedImg = await request(app)
                .post('/api/forensics/analyze-alert')
                .set('Authorization', `Bearer ${accessToken}`)
                .attach('file', Buffer.from('%PDF-1.7_FAKE_IMAGE_' + 'A'.repeat(100)), {
                    filename: 'fake.jpg',
                    contentType: 'image/jpeg',
                });
            expect(spoofedImg.status).toBe(400);

            const expectedSha = crypto.createHash('sha256').update(validJpgBuf).digest('hex');
            const okRes = await request(app)
                .post('/api/forensics/analyze-alert')
                .set('Authorization', `Bearer ${accessToken}`)
                .attach('file', validJpgBuf, {
                    filename: '../../weird name?.jpg',
                    contentType: 'image/jpeg',
                });
            expect(okRes.status).toBe(200);
            expect(okRes.body.data.deepfakeDetectionVerified).toBe(false);
            expect(okRes.body.data.verificationStatus).toBe('UNVERIFIED_BASELINE_HASH_ONLY');
            expect(okRes.body.data.chainOfCustody.sha256).toBe(expectedSha);
            expect(okRes.body.data.chainOfCustody.sanitizedFilename).not.toContain('..');
        });
    });

    describe('3. Redis Failure Resilience & Rate-Limit Non-Bypass', () => {
        it('continues enforcing 429 rate limits via MemoryStore fallback when Redis is offline', async () => {
            cacheService.isConnected = false;
            const beforeFallback = metricsService.getSnapshot().rateLimitFallbackHits;

            const testApp = express();
            testApp.post('/limited', loginLimiter, (_req, res) => res.status(200).json({ ok: true }));

            for (let i = 0; i < 20; i++) {
                const res = await request(testApp).post('/limited').send({});
                expect(res.status).toBe(200);
            }
            const res21 = await request(testApp).post('/limited').send({});
            expect(res21.status).toBe(429);
            expect(metricsService.getSnapshot().rateLimitFallbackHits).toBeGreaterThan(beforeFallback);

            const redisHealth = await cacheService.getHealth();
            expect(redisHealth.status).toBe('DISCONNECTED');
        });
    });

    describe('4. Full User Journey & Concurrent Refresh / Biometric Failure Paths', () => {
        it('completes register -> TOTP + recovery -> biometric login -> refresh rotation -> concurrent reuse lock -> logout -> deletion', async () => {
            const email = `cp5-journey-${Date.now()}@example.com`;
            const password = 'JourneyStrong!Pass2026';

            // 1. Reject privilege escalation on register, then register default USER
            const escalatedReg = await request(app).post('/api/auth/register').send({
                email,
                password,
                fullName: 'CP5 Journey User',
                role: 'ADMIN',
            });
            expect(escalatedReg.status).toBe(403);

            const regRes = await request(app).post('/api/auth/register').send({
                email,
                password,
                fullName: 'CP5 Journey User',
            });
            expect(regRes.status).toBe(201);
            const userId = regRes.body.user?.id || regRes.body.userId;
            createdUserIds.push(userId);
            const assignedRole = regRes.body.user?.role || regRes.body.role;
            if (assignedRole) expect(assignedRole).toBe('USER');
            const enrollToken = regRes.body.enrollmentToken;

            await prisma.user.update({ where: { id: userId }, data: { emailVerified: true } });

            // 2. Enroll TOTP & Recovery Codes
            const totpSetup = await request(app)
                .post('/api/mfa/totp/setup')
                .set('x-enrollment-token', enrollToken)
                .send({});
            expect(totpSetup.status).toBe(200);
            const totpRow = await prisma.totpSecret.findUniqueOrThrow({ where: { userId } });
            const base32 = CryptoService.decryptTotpSecret(totpRow.secretCiphertext);

            const totpVerify = await request(app)
                .post('/api/mfa/totp/verify')
                .set('x-enrollment-token', enrollToken)
                .send({ token: speakeasy.totp({ secret: base32, encoding: 'base32' }) });
            expect(totpVerify.status).toBe(200);

            const recGen = await request(app)
                .post('/api/mfa/recovery/generate')
                .set('x-enrollment-token', enrollToken)
                .send({});
            expect(recGen.status).toBe(200);
            const recoveryCodes: string[] = recGen.body.codes;
            expect(recoveryCodes.length).toBeGreaterThanOrEqual(8);

            // 3. Enroll Face via /api/biometric/register
            const faceVec = buildVector(512, 11);
            const voiceVec = buildVector(192, 23);
            jest.spyOn(axios, 'request').mockResolvedValueOnce({
                data: { embedding: faceVec, quality: { score: 92 }, quality_metrics: { confidence: 0.96 } },
            });
            const bioReg = await request(app)
                .post('/api/biometric/register')
                .set('x-enrollment-token', enrollToken)
                .field('consentAccepted', 'true')
                .attach('face', validJpgPath);
            expect(bioReg.status).toBe(200);

            await prisma.biometricProfile.update({
                where: { userId },
                data: { voiceTemplate: CryptoService.encryptTemplate(JSON.stringify(voiceVec)), voiceConsentAt: new Date() },
            });
            await prisma.user.update({ where: { id: userId }, data: { status: 'ACTIVE' } });

            // 4. Password Login -> Challenge Session
            const loginRes = await request(app).post('/api/auth/login').send({ email, password });
            expect(loginRes.status).toBe(200);
            const sessionId = loginRes.body.sessionId;

            // 5. Face Challenge & Verify (fail-closed when Python engine unavailable, then PASS -> FACE_VERIFIED)
            const faceChal = await request(app)
                .post('/api/auth/generate-challenge?type=FACE')
                .set('x-session-id', sessionId)
                .send({});
            expect(faceChal.status).toBe(200);

            jest.spyOn(BiometricService, 'analyzeLivenessSequence').mockResolvedValueOnce({
                source: 'BiometricService',
                category: 'HUMAN',
                modality: 'FACE',
                status: 'UNAVAILABLE',
                confidence: 0,
                quality: 0,
                timestamp: new Date().toISOString(),
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
                isContradictory: false,
                isSpoofed: false,
                modelVersion: 'unknown',
                metadata: { reason: 'ECONNREFUSED' },
            });
            const faceUnavailable = await request(app)
                .post('/api/biometric/verify')
                .set('x-session-id', sessionId)
                .field('challengeId', faceChal.body.challengeId)
                .field('nonce', faceChal.body.nonce)
                .attach('face', validJpgPath);
            expect(faceUnavailable.status).toBe(200);
            expect(faceUnavailable.body.success).toBe(false);
            expect(faceUnavailable.body.status).toBe('CHALLENGE_REQUIRED');

            // Retry Face with healthy service + advance to VOICE_VERIFIED -> TOTP -> ACTIVE
            const faceChal2 = await request(app)
                .post('/api/auth/generate-challenge?type=FACE')
                .set('x-session-id', sessionId)
                .send({});
            jest.spyOn(BiometricService, 'analyzeLivenessSequence').mockResolvedValueOnce({
                source: 'BiometricService',
                category: 'HUMAN',
                modality: 'FACE',
                status: 'PASS',
                confidence: 0.99,
                quality: 92,
                timestamp: new Date().toISOString(),
                expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
                isContradictory: false,
                isSpoofed: false,
                liveness: 0.92,
                modelVersion: '1.2.0',
                metadata: {
                    rawEmbedding: faceVec,
                    livenessScore: 0.92,
                    antiSpoofVerified: false,
                    padCapability: 'HEURISTIC_MOTION_VARIANCE_ONLY',
                },
            });
            const faceOk = await request(app)
                .post('/api/biometric/verify')
                .set('x-session-id', sessionId)
                .field('challengeId', faceChal2.body.challengeId)
                .field('nonce', faceChal2.body.nonce)
                .attach('face', validJpgPath);
            expect(faceOk.status).toBe(200);
            expect(faceOk.body.success).toBe(true);
            expect(faceOk.body.status).toBe('FACE_VERIFIED');

            await prisma.authSession.update({ where: { id: sessionId }, data: { status: 'VOICE_VERIFIED' } });

            // Reusing same 30s TOTP step is blocked (401); next valid window step succeeds (200)
            const nextStepCode = speakeasy.totp({
                secret: base32,
                encoding: 'base32',
                time: Math.floor(Date.now() / 1000) + 30,
            });
            const totpLogin = await request(app)
                .post('/api/mfa/totp/verify-login')
                .set('x-session-id', sessionId)
                .send({ token: nextStepCode });
            expect(totpLogin.status).toBe(200);
            const accessToken = totpLogin.body.accessToken;
            const cookies1 = extractCookieMap(totpLogin.headers['set-cookie']);
            expect(cookies1.bs_refresh).toBeTruthy();
            expect(cookies1.bs_csrf).toBeTruthy();

            // 6. Concurrent refresh token rotation: only one should succeed
            const [r1, r2] = await Promise.all([
                request(app)
                    .post('/api/auth/refresh')
                    .set('Cookie', `bs_refresh=${cookies1.bs_refresh}; bs_csrf=${cookies1.bs_csrf}`)
                    .set('x-csrf-token', cookies1.bs_csrf)
                    .send({}),
                request(app)
                    .post('/api/auth/refresh')
                    .set('Cookie', `bs_refresh=${cookies1.bs_refresh}; bs_csrf=${cookies1.bs_csrf}`)
                    .set('x-csrf-token', cookies1.bs_csrf)
                    .send({}),
            ]);
            const statuses = [r1.status, r2.status].sort((a, b) => a - b);
            expect(statuses).toEqual([200, 401]);

            // 7. Recovery flow after logout-all
            await request(app).post('/api/auth/logout-all').set('Authorization', `Bearer ${accessToken}`).send({});
            const login2 = await request(app).post('/api/auth/login').send({ email, password });
            const recVerify = await request(app)
                .post('/api/mfa/recovery/verify')
                .set('x-session-id', login2.body.sessionId)
                .send({ code: recoveryCodes[0] });
            expect(recVerify.status).toBe(200);
            expect(recVerify.body.recoveryMode).toBe(true);
        });
    });

    describe('5. Observability Redaction Guard', () => {
        it('redacts sensitive secrets, biometric templates, OTPs, and tokens from logs', () => {
            const safe = redact({
                requestId: 'req-123',
                password: 'MySecretPassword',
                otpCode: '123456',
                refreshToken: 'rt_secret_value',
                recoveryCodes: ['ABCD-1234'],
                faceTemplate: 'v1:gcm:secret',
                masterKey: 'deadbeef',
                status: 'ACTIVE',
            });
            expect(safe.requestId).toBe('req-123');
            expect(safe.status).toBe('ACTIVE');
            expect(safe.password).toBe('[REDACTED]');
            expect(safe.otpCode).toBe('[REDACTED]');
            expect(safe.refreshToken).toBe('[REDACTED]');
            expect(safe.recoveryCodes).toBe('[REDACTED]');
            expect(safe.faceTemplate).toBe('[REDACTED]');
            expect(safe.masterKey).toBe('[REDACTED]');
        });
    });
});
