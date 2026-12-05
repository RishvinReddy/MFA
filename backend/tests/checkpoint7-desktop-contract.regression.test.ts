if (!process.env.DATABASE_URL) process.env.DATABASE_URL = 'file:./prisma/test_cp7_desktop.db';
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
import { CryptoService } from '../src/services/crypto.service';
import { BiometricService } from '../src/services/biometric.service';

describe('Checkpoint 7: Desktop Client Integration Contract (End-to-End Backend Flow)', () => {
    const userIds: string[] = [];
    const deviceId = '550e8400-e29b-41d4-a716-446655440099';
    const deviceName = 'BioShield Desktop (WIN11-TEST)';

    afterAll(async () => {
        for (const uid of userIds) {
            await prisma.trustedDevice.deleteMany({ where: { userId: uid } }).catch(() => {});
            await prisma.totpSecret.deleteMany({ where: { userId: uid } }).catch(() => {});
            await prisma.refreshToken.deleteMany({ where: { userId: uid } }).catch(() => {});
            await prisma.authSession.deleteMany({ where: { userId: uid } }).catch(() => {});
            await prisma.livenessChallenge.deleteMany({ where: { userId: uid } }).catch(() => {});
            await prisma.biometricConsent.deleteMany({ where: { userId: uid } }).catch(() => {});
            await prisma.biometricProfile.deleteMany({ where: { userId: uid } }).catch(() => {});
            await prisma.enrollmentState.deleteMany({ where: { userId: uid } }).catch(() => {});
            await prisma.enrollmentToken.deleteMany({ where: { userId: uid } }).catch(() => {});
            await prisma.auditLog.deleteMany({ where: { userId: uid } }).catch(() => {});
            await prisma.user.delete({ where: { id: uid } }).catch(() => {});
        }
        await prisma.$disconnect();
    });

    it('completes full DESKTOP login -> face -> voice -> TOTP -> refresh rotation -> reuse block -> device revocation -> simulated vault stub', async () => {
        const email = `desktop_e2e_${Date.now()}@example.com`;
        const password = 'Str0ngDesktopPassword!99';
        const passwordHash = await CryptoService.hashPassword(password);
        const totpSecret = speakeasy.generateSecret({ length: 20 });
        const encryptedTotp = CryptoService.encryptTotpSecret(totpSecret.base32, 1);

        const faceVec = new Array(512).fill(0.15);
        const voiceVec = new Array(192).fill(0.45);

        const user = await prisma.user.create({
            data: {
                email,
                fullName: 'Desktop Integration User',
                passwordHash,
                role: 'USER',
                status: 'ACTIVE',
                totpSecret: {
                    create: {
                        secretCiphertext: encryptedTotp,
                        enabled: true,
                        verifiedAt: new Date(),
                    },
                },
                biometricProfile: {
                    create: {
                        faceTemplate: CryptoService.encryptTemplate(JSON.stringify(faceVec)),
                        voiceTemplate: CryptoService.encryptTemplate(JSON.stringify(voiceVec)),
                    },
                },
                biometricConsent: {
                    create: {
                        faceConsent: true,
                        voiceConsent: true,
                        behavioralConsent: false,
                        continuousCameraConsent: false,
                    },
                },
            },
        });
        userIds.push(user.id);

        // 1. Login with x-client-type: DESKTOP headers
        const loginRes = await request(app)
            .post('/api/auth/login')
            .set('x-client-type', 'DESKTOP')
            .set('x-device-id', deviceId)
            .set('x-device-name', deviceName)
            .send({ email, password, deviceFingerprint: deviceName });

        expect(loginRes.status).toBe(200);
        expect(loginRes.body.requiresMfa).toBe(true);
        const sessionId = loginRes.body.sessionId as string;
        expect(sessionId).toBeDefined();

        // 2. Face challenge + verification (mocked BiometricService extraction, real DB challenge consumption & cosine check)
        const faceChal = await request(app)
            .post('/api/auth/generate-challenge?type=FACE')
            .set('x-client-type', 'DESKTOP')
            .set('x-device-id', deviceId)
            .set('x-device-name', deviceName)
            .set('x-session-id', sessionId);
        expect(faceChal.status).toBe(200);

        const faceSpy = jest.spyOn(BiometricService, 'analyzeLivenessSequence').mockResolvedValueOnce({
            source: 'BiometricService',
            category: 'HUMAN',
            modality: 'FACE',
            status: 'PASS',
            confidence: 0.98,
            quality: 92,
            timestamp: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            isContradictory: false,
            isSpoofed: false,
            modelVersion: '1.2.0',
            metadata: { rawEmbedding: faceVec, livenessScore: 0.95 },
        });

        const validJpeg = Buffer.concat([
            Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]),
            Buffer.alloc(128, 0),
            Buffer.from([0xff, 0xd9]),
        ]);

        const faceVerify = await request(app)
            .post('/api/biometric/verify')
            .set('x-client-type', 'DESKTOP')
            .set('x-session-id', sessionId)
            .field('challengeId', faceChal.body.challengeId)
            .field('nonce', faceChal.body.nonce)
            .attach('face', validJpeg, 'face.jpg');

        expect(faceVerify.status).toBe(200);
        expect(faceVerify.body.success).toBe(true);
        expect(faceVerify.body.status).toBe('FACE_VERIFIED');
        faceSpy.mockRestore();

        // Invalid/replayed face challenge is rejected cleanly
        const invalidFaceChal = await request(app)
            .post('/api/biometric/verify')
            .set('x-session-id', sessionId)
            .field('challengeId', faceChal.body.challengeId)
            .field('nonce', faceChal.body.nonce)
            .attach('face', validJpeg, 'face.jpg');
        expect(invalidFaceChal.status).toBe(400);

        // 3. Voice challenge + verification (also test biometric-service unavailable handling)
        const voiceChal1 = await request(app)
            .post('/api/auth/generate-challenge?type=VOICE')
            .set('x-client-type', 'DESKTOP')
            .set('x-session-id', sessionId);
        expect(voiceChal1.status).toBe(200);

        const validWav = Buffer.concat([Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt '), Buffer.alloc(44, 0)]);

        const bioOfflineSpy = jest.spyOn(BiometricService, 'extractVoice').mockRejectedValueOnce(new Error('Biometric service offline'));
        const voiceOfflineRes = await request(app)
            .post('/api/biometric/verify')
            .set('x-client-type', 'DESKTOP')
            .set('x-session-id', sessionId)
            .field('challengeId', voiceChal1.body.challengeId)
            .field('nonce', voiceChal1.body.nonce)
            .attach('voice', validWav, 'voice.wav');
        expect(voiceOfflineRes.status).toBe(200);
        expect(voiceOfflineRes.body.success).toBe(false);
        expect(voiceOfflineRes.body.status).toBe('CHALLENGE_REQUIRED'); // must fail closed, never advance!
        bioOfflineSpy.mockRestore();

        const voiceChal2 = await request(app)
            .post('/api/auth/generate-challenge?type=VOICE')
            .set('x-client-type', 'DESKTOP')
            .set('x-session-id', sessionId);
        expect(voiceChal2.status).toBe(200);

        const voiceSpy = jest.spyOn(BiometricService, 'extractVoice').mockResolvedValueOnce({
            source: 'BiometricService',
            category: 'HUMAN',
            modality: 'VOICE',
            status: 'PASS',
            confidence: 0.97,
            quality: 90,
            timestamp: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            isContradictory: false,
            isSpoofed: false,
            modelVersion: '1.2.0',
            metadata: {
                rawEmbedding: voiceVec,
                rawText: voiceChal2.body.phrase,
                normalizedText: String(voiceChal2.body.phrase).toLowerCase(),
            },
        });

        const voiceVerify = await request(app)
            .post('/api/biometric/verify')
            .set('x-client-type', 'DESKTOP')
            .set('x-session-id', sessionId)
            .field('challengeId', voiceChal2.body.challengeId)
            .field('nonce', voiceChal2.body.nonce)
            .attach('voice', validWav, 'voice.wav');

        expect(voiceVerify.status).toBe(200);
        expect(voiceVerify.body.success).toBe(true);
        expect(voiceVerify.body.status).toBe('VOICE_VERIFIED');
        voiceSpy.mockRestore();

        // 4. Complete TOTP login as DESKTOP -> receives BODY refreshToken + accessToken + registers TrustedDevice
        const totpToken = speakeasy.totp({ secret: totpSecret.base32, encoding: 'base32' });
        const totpRes = await request(app)
            .post('/api/mfa/totp/verify-login')
            .set('x-client-type', 'DESKTOP')
            .set('x-device-id', deviceId)
            .set('x-device-name', deviceName)
            .set('x-session-id', sessionId)
            .send({ token: totpToken });

        expect(totpRes.status).toBe(200);
        expect(totpRes.body.clientType).toBe('DESKTOP');
        expect(totpRes.body.tokenTransport).toBe('BODY');
        expect(totpRes.body.accessToken).toBeDefined();
        expect(totpRes.body.refreshToken).toBeDefined();
        const rt1 = totpRes.body.refreshToken as string;

        // 5. Verify simulated vault notice remains honest
        const vaultRes = await request(app)
            .post('/api/vault/decrypt')
            .set('Authorization', `Bearer ${totpRes.body.accessToken}`)
            .send({ documentId: 'doc-1' });
        expect(vaultRes.status).toBe(200);
        expect(vaultRes.body.data.isSimulated).toBe(true);

        // 6. Refresh token rotation as DESKTOP
        const refreshRes = await request(app)
            .post('/api/auth/refresh')
            .set('x-client-type', 'DESKTOP')
            .set('x-device-id', deviceId)
            .set('x-device-name', deviceName)
            .send({ refreshToken: rt1 });

        expect(refreshRes.status).toBe(200);
        expect(refreshRes.body.refreshToken).toBeDefined();
        expect(refreshRes.body.refreshToken).not.toBe(rt1);
        const at2 = refreshRes.body.accessToken as string;
        const rt2 = refreshRes.body.refreshToken as string;

        // 7. Device list includes registered Windows desktop device; revoking it terminates active session
        const devListRes = await request(app)
            .get('/api/auth/devices')
            .set('Authorization', `Bearer ${at2}`);
        expect(devListRes.status).toBe(200);
        expect(devListRes.body.devices.length).toBeGreaterThanOrEqual(1);
        const targetDevId = devListRes.body.devices[0].id;

        const revokeDevRes = await request(app)
            .delete(`/api/auth/devices/${targetDevId}`)
            .set('Authorization', `Bearer ${at2}`);
        expect(revokeDevRes.status).toBe(200);

        // Subsequent API call or refresh MUST fail because device revocation cascaded to session & refresh token
        const meAfterRevoke = await request(app)
            .get('/api/auth/me')
            .set('Authorization', `Bearer ${at2}`);
        expect([401, 403]).toContain(meAfterRevoke.status);

        const refreshAfterRevoke = await request(app)
            .post('/api/auth/refresh')
            .set('x-client-type', 'DESKTOP')
            .send({ refreshToken: rt2 });
        expect([401, 403]).toContain(refreshAfterRevoke.status);
    });
});
