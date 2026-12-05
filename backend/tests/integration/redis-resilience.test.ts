if (!process.env.DATABASE_URL) process.env.DATABASE_URL = 'file:./prisma/test_redis_resilience.db';
if (!process.env.JWT_SECRET) process.env.JWT_SECRET = 'test_jwt_secret_0123456789abcdef0123456789abcdef';
if (!process.env.REFRESH_SECRET) process.env.REFRESH_SECRET = 'test_refresh_secret_0123456789abcdef0123456789';
if (!process.env.MASTER_KEY_HEX) process.env.MASTER_KEY_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
if (!process.env.BIOMETRIC_KEY) process.env.BIOMETRIC_KEY = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
if (!process.env.BIOMETRIC_SERVICE_URL) process.env.BIOMETRIC_SERVICE_URL = 'http://127.0.0.1:5000';
if (!process.env.BIOMETRIC_API_KEY) process.env.BIOMETRIC_API_KEY = 'test_biometric_key_0123456789';

import request from 'supertest';
import express from 'express';
import rateLimit from 'express-rate-limit';
import Redis from 'ioredis';
import app from '../../src/index';
import prisma from '../../src/prisma';
import { cacheService } from '../../src/services/cache.service';
import { metricsService } from '../../src/services/metrics.service';
import { CryptoService } from '../../src/services/crypto.service';
import speakeasy from 'speakeasy';

jest.unmock('rate-limit-redis');
import { ResilientRateLimitStore } from '../../src/middleware';

const REDIS_AVAILABLE = process.env.REDIS_AVAILABLE === 'true';
const describeIfRedis = REDIS_AVAILABLE ? describe : describe.skip;

async function waitUntilConnected(timeoutMs = 6000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (!cacheService.isConnected && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
    }
    return cacheService.isConnected;
}

describeIfRedis('Checkpoint 6B: Live Redis Resilience, Auth & Outage Recovery', () => {
    const createdUserIds: string[] = [];

    beforeAll(async () => {
        const connected = await waitUntilConnected(6000);
        if (!connected) {
            throw new Error('Redis did not reach ready state before integration suite started');
        }
    });

    afterAll(async () => {
        for (const id of createdUserIds) {
            await prisma.authSession.deleteMany({ where: { userId: id } }).catch(() => {});
            await prisma.refreshToken.deleteMany({ where: { userId: id } }).catch(() => {});
            await prisma.user.delete({ where: { id } }).catch(() => {});
        }
        await cacheService.close();
        await prisma.$disconnect();
    });

    it('rejects Redis connections with invalid password cleanly', async () => {
        const parsed = new URL(process.env.REDIS_URL || 'redis://127.0.0.1:6379');
        const badUrl = `redis://:invalid_wrong_password@${parsed.hostname}:${parsed.port || 6379}`;
        const badClient = new Redis(badUrl, {
            maxRetriesPerRequest: 0,
            connectTimeout: 2000,
            enableOfflineQueue: false,
            retryStrategy: () => null,
        });
        badClient.on('error', () => {});
        await expect(badClient.ping()).rejects.toThrow();
        badClient.disconnect();
    });

    it('distinguishes /live and /ready when Redis is online vs offline, and reconnects cleanly', async () => {
        const liveOnline = await request(app).get('/live');
        expect(liveOnline.status).toBe(200);
        expect(liveOnline.body.status).toBe('alive');

        const readyOnline = await request(app).get('/ready');
        expect(readyOnline.status).toBe(200);
        expect(readyOnline.body.database).toBe('ready');
        expect(readyOnline.body.redis).toBe('ready');

        // Simulate abrupt Redis loss mid-operation
        await cacheService.close();
        expect((await cacheService.getHealth()).status).toBe('DISCONNECTED');

        const liveOffline = await request(app).get('/live');
        expect(liveOffline.status).toBe(200);

        const readyOffline = await request(app).get('/ready');
        expect(readyOffline.status).toBe(200);
        expect(readyOffline.body.database).toBe('ready');
        expect(readyOffline.body.redis).toBe('fallback_in_memory');
        expect(readyOffline.body.status).toBe('degraded');

        // Reconnect cleanly
        cacheService.initClient(process.env.REDIS_URL || 'redis://127.0.0.1:6379');
        expect(await waitUntilConnected(5000)).toBe(true);

        const readyRestored = await request(app).get('/ready');
        expect(readyRestored.status).toBe(200);
        expect(readyRestored.body.redis).toBe('ready');
    });

    it('falls back to MemoryStore without rate-limit bypass when Redis disconnects mid-traffic and resumes Redis on reconnect', async () => {
        const prefix = `bioshield:rl:test:${Date.now()}:outage:`;
        const store = new ResilientRateLimitStore(prefix);

        const testApp = express();
        testApp.post('/limited', rateLimit({
            windowMs: 60_000,
            max: 3,
            store: store as any,
            passOnStoreError: false,
            message: { success: false, error: { code: 429, message: 'Rate limited' } },
        }), (req, res) => res.status(200).json({ ok: true }));

        // 1. Two requests go through live Redis
        expect((await request(testApp).post('/limited')).status).toBe(200);
        expect((await request(testApp).post('/limited')).status).toBe(200);
        expect((store as any).redisReady).toBe(true);

        // 2. Drop Redis mid-traffic -> fallback MemoryStore MUST still count and block with 429
        const beforeFallbackCount = metricsService.getSnapshot().rateLimitFallbackHits;
        await cacheService.close();

        expect((await request(testApp).post('/limited')).status).toBe(200); // mem=1
        expect((await request(testApp).post('/limited')).status).toBe(200); // mem=2
        expect((await request(testApp).post('/limited')).status).toBe(200); // mem=3
        const blocked = await request(testApp).post('/limited');          // mem=4 -> 429!
        expect(blocked.status).toBe(429);
        expect(metricsService.getSnapshot().rateLimitFallbackHits).toBeGreaterThan(beforeFallbackCount);

        // 3. Reconnect Redis -> 3rd Redis request passes and 4th Redis request hits 429 on Redis store
        cacheService.initClient(process.env.REDIS_URL || 'redis://127.0.0.1:6379');
        expect(await waitUntilConnected(5000)).toBe(true);

        expect((await request(testApp).post('/limited')).status).toBe(200); // redis=3
        const redisBlocked = await request(testApp).post('/limited');       // redis=4 -> 429!
        expect(redisBlocked.status).toBe(429);

        await cacheService.invalidatePrefix(prefix);
        store.shutdown();
    });

    it('keeps DB session, refresh rotation, and logout revocation authoritative while Redis is unavailable', async () => {
        const email = `redis_outage_${Date.now()}@example.com`;
        const password = 'Str0ngOutagePassword!99';
        const passwordHash = await CryptoService.hashPassword(password);
        const totpSecret = speakeasy.generateSecret({ length: 20 });
        const encryptedTotp = CryptoService.encryptTotpSecret(totpSecret.base32);

        const user = await prisma.user.create({
            data: {
                email,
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
            },
        });
        createdUserIds.push(user.id);

        // Drop Redis BEFORE login -> auth lifecycle must remain authoritative via DB
        await cacheService.close();
        expect(cacheService.isConnected).toBe(false);

        const loginRes = await request(app)
            .post('/api/auth/login')
            .set('x-client-type', 'DESKTOP')
            .send({ email, password });
        expect(loginRes.status).toBe(200);
        expect(loginRes.body.requiresMfa).toBe(true);
        const challengeSessionId = loginRes.body.sessionId;
        expect(challengeSessionId).toBeDefined();

        // Advance challenge session past biometric stage cleanly in DB (authoritative)
        await prisma.authSession.update({
            where: { id: challengeSessionId },
            data: { status: 'VOICE_VERIFIED' },
        });

        const totpCode = speakeasy.totp({ secret: totpSecret.base32, encoding: 'base32' });
        const mfaRes = await request(app)
            .post('/api/mfa/totp/verify-login')
            .set('x-session-id', challengeSessionId)
            .set('x-client-type', 'DESKTOP')
            .send({ token: totpCode });
        expect(mfaRes.status).toBe(200);
        const accessToken = mfaRes.body.accessToken;
        const refreshToken = mfaRes.body.refreshToken;
        expect(accessToken).toBeDefined();
        expect(refreshToken).toBeDefined();

        // Refresh must succeed and rotate during Redis outage
        const refreshRes = await request(app)
            .post('/api/auth/refresh')
            .set('x-client-type', 'DESKTOP')
            .send({ refreshToken });
        expect(refreshRes.status).toBe(200);
        const newAccessToken = refreshRes.body.accessToken;
        const newRefreshToken = refreshRes.body.refreshToken;
        expect(newRefreshToken).toBeDefined();
        expect(newRefreshToken).not.toBe(refreshToken);

        // Replayed old refresh token MUST trigger reuse revocation even during Redis outage
        const replayRes = await request(app)
            .post('/api/auth/refresh')
            .set('x-client-type', 'DESKTOP')
            .send({ refreshToken });
        expect([401, 403]).toContain(replayRes.status);

        // Both rotated refresh token and access token for that compromised family are now revoked
        const afterReplayRefresh = await request(app)
            .post('/api/auth/refresh')
            .set('x-client-type', 'DESKTOP')
            .send({ refreshToken: newRefreshToken });
        expect([401, 403]).toContain(afterReplayRefresh.status);

        const revokedLogoutAttempt = await request(app)
            .post('/api/auth/logout')
            .set('Authorization', `Bearer ${newAccessToken}`)
            .send({});
        expect([401, 403]).toContain(revokedLogoutAttempt.status);

        // Fresh login -> explicit logout MUST revoke DB session while Redis remains offline
        const login2 = await request(app)
            .post('/api/auth/login')
            .set('x-client-type', 'DESKTOP')
            .send({ email, password });
        expect(login2.status).toBe(200);
        const session2Id = login2.body.sessionId;
        await prisma.authSession.update({
            where: { id: session2Id },
            data: { status: 'VOICE_VERIFIED' },
        });
        const totpCode2 = speakeasy.totp({ secret: totpSecret.base32, encoding: 'base32', time: Date.now() / 1000 + 30 });
        const mfa2 = await request(app)
            .post('/api/mfa/totp/verify-login')
            .set('x-session-id', session2Id)
            .set('x-client-type', 'DESKTOP')
            .send({ token: totpCode2 });
        expect(mfa2.status).toBe(200);

        const logoutRes = await request(app)
            .post('/api/auth/logout')
            .set('Authorization', `Bearer ${mfa2.body.accessToken}`)
            .send({ refreshToken: mfa2.body.refreshToken });
        expect(logoutRes.status).toBe(200);

        const afterLogoutRefresh = await request(app)
            .post('/api/auth/refresh')
            .set('x-client-type', 'DESKTOP')
            .send({ refreshToken: mfa2.body.refreshToken });
        expect([401, 403]).toContain(afterLogoutRefresh.status);

        // Reconnect Redis for teardown cleanliness
        cacheService.initClient(process.env.REDIS_URL || 'redis://127.0.0.1:6379');
        await waitUntilConnected(5000);
    });
});
