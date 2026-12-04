import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';

// Isolated temporary SQLite DB for verifying one-time concurrency-safe PRIMARY_ADMIN bootstrap
const isolatedDbPath = path.resolve(__dirname, `../prisma/p0_bootstrap_test_${Date.now()}.db`);
process.env.DATABASE_URL = `file:${isolatedDbPath}`;

import request from 'supertest';
import app from '../src/index';
import prisma from '../src/prisma';

describe('P0 Security Regression - One-Time Primary Admin Bootstrap', () => {
    beforeAll(() => {
        execSync('npx prisma migrate deploy', {
            cwd: path.resolve(__dirname, '..'),
            env: { ...process.env, DATABASE_URL: `file:${isolatedDbPath}` },
            stdio: 'pipe',
        });
    });

    afterAll(async () => {
        await prisma.$disconnect();
        if (fs.existsSync(isolatedDbPath)) {
            fs.unlinkSync(isolatedDbPath);
        }
    });

    it('rejects bootstrap when token is missing or invalid', async () => {
        const missingRes = await request(app)
            .post('/api/auth/bootstrap-admin')
            .send({ email: 'root1@bioshield.local', password: 'StrongPassword123!' });
        expect(missingRes.status).toBe(403);

        const wrongRes = await request(app)
            .post('/api/auth/bootstrap-admin')
            .set('x-bootstrap-token', 'wrong-bootstrap-token')
            .send({ email: 'root2@bioshield.local', password: 'StrongPassword123!' });
        expect(wrongRes.status).toBe(403);
    });

    it('allows only one PRIMARY_ADMIN under concurrent bootstrap attempts and blocks subsequent attempts', async () => {
        const token = process.env.BOOTSTRAP_ADMIN_TOKEN!;

        const concurrentAttempts = await Promise.all(
            [1, 2, 3, 4, 5].map((n) =>
                request(app)
                    .post('/api/auth/bootstrap-admin')
                    .set('x-bootstrap-token', token)
                    .send({
                        email: `primary-${n}@bioshield.local`,
                        password: 'StrongPassword123!',
                        fullName: `Primary ${n}`,
                    })
            )
        );

        const created = concurrentAttempts.filter((r) => r.status === 201);
        const conflicts = concurrentAttempts.filter((r) => r.status === 409);

        expect(created.length).toBe(1);
        expect(conflicts.length).toBe(4);
        expect(created[0].body.role).toBe('PRIMARY_ADMIN');

        const primaryAdmins = await prisma.user.findMany({ where: { role: 'PRIMARY_ADMIN' } });
        expect(primaryAdmins.length).toBe(1);

        const bootstrapRows = await prisma.systemBootstrap.findMany();
        expect(bootstrapRows.length).toBe(1);

        // Subsequent repeat bootstrap must fail
        const repeatRes = await request(app)
            .post('/api/auth/bootstrap-admin')
            .set('x-bootstrap-token', token)
            .send({
                email: 'another-primary@bioshield.local',
                password: 'StrongPassword123!',
            });
        expect(repeatRes.status).toBe(409);
    });
});
