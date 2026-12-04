import crypto from 'crypto';
import request from 'supertest';
import app from '../src/index';
import prisma from '../src/prisma';
import { generateToken } from '../src/authUtils';
import { CryptoService } from '../src/services/crypto.service';

// --- Minimal Pure-Node CBOR + ECDSA P-256 Virtual WebAuthn Authenticator ---

function cborEncodeUint(majorType: number, value: number): Buffer {
    const prefix = majorType << 5;
    if (value < 24) return Buffer.from([prefix | value]);
    if (value < 256) return Buffer.from([prefix | 24, value]);
    const buf = Buffer.alloc(3);
    buf[0] = prefix | 25;
    buf.writeUInt16BE(value, 1);
    return buf;
}

function cborEncodeInt(val: number): Buffer {
    if (val >= 0) return cborEncodeUint(0, val);
    return cborEncodeUint(1, -1 - val);
}

function cborEncodeBytes(buf: Buffer): Buffer {
    return Buffer.concat([cborEncodeUint(2, buf.length), buf]);
}

function cborEncodeText(str: string): Buffer {
    const b = Buffer.from(str, 'utf8');
    return Buffer.concat([cborEncodeUint(3, b.length), b]);
}

function cborEncodeMap(entries: Array<[number | string, Buffer]>): Buffer {
    const header = cborEncodeUint(5, entries.length);
    const parts: Buffer[] = [header];
    for (const [k, v] of entries) {
        parts.push(typeof k === 'number' ? cborEncodeInt(k) : cborEncodeText(k));
        parts.push(v);
    }
    return Buffer.concat(parts);
}

class VirtualPlatformAuthenticator {
    public credentialId: Buffer;
    private privateKey: crypto.KeyObject;
    private publicKeyCose: Buffer;
    public counter = 0;

    constructor() {
        this.credentialId = crypto.randomBytes(16);
        const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
        this.privateKey = privateKey;
        const jwk = publicKey.export({ format: 'jwk' });
        const x = Buffer.from(jwk.x!, 'base64url');
        const y = Buffer.from(jwk.y!, 'base64url');

        // COSE EC2 ES256 Public Key: {1: 2 (EC2), 3: -7 (ES256), -1: 1 (P-256), -2: x, -3: y}
        this.publicKeyCose = cborEncodeMap([
            [1, cborEncodeInt(2)],
            [3, cborEncodeInt(-7)],
            [-1, cborEncodeInt(1)],
            [-2, cborEncodeBytes(x)],
            [-3, cborEncodeBytes(y)],
        ]);
    }

    createAttestation(challenge: string, origin: string, rpId: string) {
        this.counter += 1;
        const clientDataRaw = Buffer.from(
            JSON.stringify({
                type: 'webauthn.create',
                challenge,
                origin,
                crossOrigin: false,
            }),
            'utf8'
        );

        const rpIdHash = crypto.createHash('sha256').update(rpId).digest();
        const flags = Buffer.from([0x45]); // UP (0x01) | UV (0x04) | AT (0x40)
        const counterBuf = Buffer.alloc(4);
        counterBuf.writeUInt32BE(this.counter, 0);
        const aaguid = Buffer.alloc(16, 0);
        const credIdLen = Buffer.alloc(2);
        credIdLen.writeUInt16BE(this.credentialId.length, 0);

        const authData = Buffer.concat([rpIdHash, flags, counterBuf, aaguid, credIdLen, this.credentialId, this.publicKeyCose]);
        const attestationObj = cborEncodeMap([
            ['fmt', cborEncodeText('none')],
            ['attStmt', cborEncodeMap([])],
            ['authData', cborEncodeBytes(authData)],
        ]);

        const credIdB64 = this.credentialId.toString('base64url');
        return {
            id: credIdB64,
            rawId: credIdB64,
            type: 'public-key',
            clientExtensionResults: {},
            response: {
                clientDataJSON: clientDataRaw.toString('base64url'),
                attestationObject: attestationObj.toString('base64url'),
                transports: ['internal'],
            },
        };
    }

    createAssertion(challenge: string, origin: string, rpId: string, overrideCounter?: number) {
        const nextCounter = overrideCounter !== undefined ? overrideCounter : ++this.counter;
        const clientDataRaw = Buffer.from(
            JSON.stringify({
                type: 'webauthn.get',
                challenge,
                origin,
                crossOrigin: false,
            }),
            'utf8'
        );
        const rpIdHash = crypto.createHash('sha256').update(rpId).digest();
        const flags = Buffer.from([0x05]); // UP (0x01) | UV (0x04)
        const counterBuf = Buffer.alloc(4);
        counterBuf.writeUInt32BE(nextCounter, 0);
        const authData = Buffer.concat([rpIdHash, flags, counterBuf]);

        const clientDataHash = crypto.createHash('sha256').update(clientDataRaw).digest();
        const signedData = Buffer.concat([authData, clientDataHash]);
        const signature = crypto.sign('sha256', signedData, this.privateKey);

        const credIdB64 = this.credentialId.toString('base64url');
        return {
            id: credIdB64,
            rawId: credIdB64,
            type: 'public-key',
            clientExtensionResults: {},
            response: {
                clientDataJSON: clientDataRaw.toString('base64url'),
                authenticatorData: authData.toString('base64url'),
                signature: signature.toString('base64url'),
            },
        };
    }
}

describe('Checkpoint 3 - WebAuthn Cryptographic Verification & Lifecycle Regression Suite', () => {
    jest.setTimeout(60000);
    const createdUserIds: string[] = [];
    const origRpId = process.env.WEBAUTHN_RP_ID;
    const origOrigin = process.env.WEBAUTHN_ORIGIN;

    beforeAll(() => {
        process.env.WEBAUTHN_RP_ID = 'localhost';
        process.env.WEBAUTHN_ORIGIN = 'http://localhost:5173';
    });

    afterAll(async () => {
        process.env.WEBAUTHN_RP_ID = origRpId;
        process.env.WEBAUTHN_ORIGIN = origOrigin;

        if (createdUserIds.length > 0) {
            await prisma.webAuthnChallenge.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.refreshToken.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.trustedDevice.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.auditLog.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.securityEvent.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.authSession.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.webAuthnCredential.deleteMany({ where: { userId: { in: createdUserIds } } });
            await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
        }
    });

    const createUserFixture = async () => {
        const email = `cp3-webauthn-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@example.com`;
        const passwordHash = await CryptoService.hashPassword('StrongPassword123!');
        const user = await prisma.user.create({
            data: {
                email,
                fullName: 'WebAuthn Fixture',
                passwordHash,
                role: 'USER',
                status: 'ACTIVE',
                emailVerified: true,
                mfaEnabled: true,
            },
        });
        createdUserIds.push(user.id);

        const activeSession = await prisma.authSession.create({
            data: {
                userId: user.id,
                ipAddress: '127.0.0.1',
                device: 'Browser',
                clientType: 'WEB',
                status: 'ACTIVE',
                isActive: true,
                expiresAt: new Date(Date.now() + 3600_000),
                lastAuthenticatedAt: new Date(),
                lastActivityAt: new Date(),
            },
        });

        const accessToken = generateToken({
            id: user.id,
            userId: user.id,
            email: user.email,
            role: user.role,
            sessionId: activeSession.id,
            assuranceLevel: 'MULTIFACTOR',
            authTime: Math.floor(Date.now() / 1000),
        });

        return { user, activeSession, accessToken };
    };

    it('rejects untrusted origins, verifies real registration, authenticates and issues session/tokens, blocks replay and counter rollback, and supports revocation', async () => {
        const fixture = await createUserFixture();
        const authenticator = new VirtualPlatformAuthenticator();

        // 1. Get Registration Options
        const regOpts = await request(app)
            .post('/api/webauthn/register/options')
            .set('Authorization', `Bearer ${fixture.accessToken}`)
            .send({});
        expect(regOpts.status).toBe(200);
        expect(regOpts.body.challenge).toBeTruthy();

        // 2. Reject untrusted origin
        const evilAttestation = authenticator.createAttestation(regOpts.body.challenge, 'https://evil.attacker', 'localhost');
        const evilVerify = await request(app)
            .post('/api/webauthn/register/verify')
            .set('Authorization', `Bearer ${fixture.accessToken}`)
            .send({ response: evilAttestation, deviceName: 'Evil Origin Key' });
        expect(evilVerify.status).toBe(400);

        // 3. Legitimate registration succeeds
        const goodAttestation = authenticator.createAttestation(regOpts.body.challenge, 'http://localhost:5173', 'localhost');
        const goodRegVerify = await request(app)
            .post('/api/webauthn/register/verify')
            .set('Authorization', `Bearer ${fixture.accessToken}`)
            .send({ response: goodAttestation, deviceName: 'Windows Hello' });
        expect(goodRegVerify.status).toBe(200);
        expect(goodRegVerify.body.verified).toBe(true);
        const credDbId = goodRegVerify.body.credentialId;

        // 4. Replaying same registration challenge fails
        const replayReg = await request(app)
            .post('/api/webauthn/register/verify')
            .set('Authorization', `Bearer ${fixture.accessToken}`)
            .send({ response: goodAttestation });
        expect(replayReg.status).toBe(400);

        // 5. WebAuthn Authentication Ceremony on Challenge Session -> Real Session & Tokens!
        const chalSession = await prisma.authSession.create({
            data: {
                userId: fixture.user.id,
                ipAddress: '127.0.0.1',
                device: 'Desktop Passkey',
                clientType: 'DESKTOP',
                status: 'CHALLENGE_REQUIRED',
                mfaRequired: true,
                isActive: true,
                expiresAt: new Date(Date.now() + 10 * 60 * 1000),
            },
        });

        // Cross-email lookup blocked
        const crossEmail = await request(app)
            .post('/api/webauthn/authenticate/options')
            .set('x-session-id', chalSession.id)
            .send({ email: 'other-user@example.com' });
        expect(crossEmail.status).toBe(403);

        const authOpts = await request(app)
            .post('/api/webauthn/authenticate/options')
            .set('x-session-id', chalSession.id)
            .send({ email: fixture.user.email });
        expect(authOpts.status).toBe(200);
        expect(authOpts.body.options.challenge).toBeTruthy();

        const assertion = authenticator.createAssertion(authOpts.body.options.challenge, 'http://localhost:5173', 'localhost');
        const authVerify = await request(app)
            .post('/api/webauthn/authenticate/verify')
            .set('x-session-id', chalSession.id)
            .set('x-client-type', 'DESKTOP')
            .send({ userId: fixture.user.id, response: assertion });

        expect(authVerify.status).toBe(200);
        expect(authVerify.body.verified).toBe(true);
        expect(authVerify.body.accessToken).toBeTruthy();
        expect(authVerify.body.refreshToken).toBeTruthy();

        // Issued accessToken grants access to /api/auth/me with PASSWORD_WEBAUTHN authMethod
        const meRes = await request(app)
            .get('/api/auth/me')
            .set('Authorization', `Bearer ${authVerify.body.accessToken}`);
        expect(meRes.status).toBe(200);
        expect(meRes.body.user.authMethod).toBe('PASSWORD_WEBAUTHN');

        // 6. Replay of same assertion MUST fail
        const chalSession2 = await prisma.authSession.create({
            data: {
                userId: fixture.user.id,
                ipAddress: '127.0.0.1',
                device: 'Desktop',
                clientType: 'DESKTOP',
                status: 'CHALLENGE_REQUIRED',
                isActive: true,
                expiresAt: new Date(Date.now() + 10 * 60 * 1000),
            },
        });
        const replayAssertion = await request(app)
            .post('/api/webauthn/authenticate/verify')
            .set('x-session-id', chalSession2.id)
            .send({ response: assertion });
        expect(replayAssertion.status).toBe(400);

        // 7. Counter rollback detection
        const authOpts2 = await request(app)
            .post('/api/webauthn/authenticate/options')
            .set('x-session-id', chalSession2.id)
            .send({});
        expect(authOpts2.status).toBe(200);
        const rollbackAssertion = authenticator.createAssertion(
            authOpts2.body.options.challenge,
            'http://localhost:5173',
            'localhost',
            1 // older counter <= stored counter
        );
        const rollbackRes = await request(app)
            .post('/api/webauthn/authenticate/verify')
            .set('x-session-id', chalSession2.id)
            .send({ response: rollbackAssertion });
        expect(rollbackRes.status).toBe(401);

        // 8. List & Revoke Passkey (and verify revoked passkey is rejected)
        const listCreds = await request(app)
            .get('/api/webauthn/credentials')
            .set('Authorization', `Bearer ${authVerify.body.accessToken}`);
        expect(listCreds.status).toBe(200);
        expect(listCreds.body.credentials.length).toBe(1);

        const revokeCred = await request(app)
            .delete(`/api/webauthn/credentials/${credDbId}`)
            .set('Authorization', `Bearer ${authVerify.body.accessToken}`);
        expect(revokeCred.status).toBe(200);

        const authOpts3 = await request(app)
            .post('/api/webauthn/authenticate/options')
            .set('x-session-id', chalSession2.id)
            .send({});
        const postRevokeAssertion = authenticator.createAssertion(
            authOpts3.body.options.challenge,
            'http://localhost:5173',
            'localhost',
            10
        );
        const postRevokeRes = await request(app)
            .post('/api/webauthn/authenticate/verify')
            .set('x-session-id', chalSession2.id)
            .send({ response: postRevokeAssertion });
        expect(postRevokeRes.status).toBe(400);
    });
});
