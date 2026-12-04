import prisma from '../prisma';
import { AppError } from '../middleware';
import { generateToken } from '../authUtils';
import { logEvent } from './audit.service';
import { CryptoService } from './crypto.service';
import { RefreshTokenService } from './refreshToken.service';
import { ClientMetadata, normalizeClientType } from '../utils/clientContext';
import speakeasy from 'speakeasy';
import QRCode from 'qrcode';
import { registerSchema, bootstrapAdminSchema } from '../validators/auth.validator';

export class AuthService {
    /**
     * Public self-registration.
     * Security invariant: always creates a standard USER in ENROLLMENT_REQUIRED state.
     * Never accepts client-supplied roles and never overwrites an existing user.
     */
    async register(data: unknown, ipAddress: string = 'unknown') {
        if (data && typeof data === 'object' && ('role' in data || 'status' in data || 'emailVerified' in data || 'mfaEnabled' in data)) {
            throw new AppError(403, 'Forbidden: Role or privilege assignment is not permitted on public registration.');
        }

        const parsed = registerSchema.parse(data);
        const normalizedEmail = parsed.email.trim().toLowerCase();

        const existingUser = await prisma.user.findUnique({
            where: { email: normalizedEmail },
        });

        if (existingUser) {
            throw new AppError(400, 'User already exists');
        }

        const fullName =
            parsed.fullName?.trim() ||
            [parsed.firstName?.trim(), parsed.lastName?.trim()].filter(Boolean).join(' ') ||
            undefined;

        const passwordHash = await CryptoService.hashPassword(parsed.password);
        const mfaSecret = speakeasy.generateSecret({
            length: 20,
            name: `BioShield (${normalizedEmail})`,
        });
        const encryptedTotp = CryptoService.encryptTotpSecret(mfaSecret.base32, 1);

        const user = await prisma.$transaction(async (tx) => {
            const dbUser = await tx.user.create({
                data: {
                    email: normalizedEmail,
                    fullName,
                    passwordHash,
                    mfaEnabled: true,
                    emailVerified: false,
                    status: 'ENROLLMENT_REQUIRED',
                    role: 'USER',
                },
            });

            await tx.totpSecret.create({
                data: {
                    userId: dbUser.id,
                    secretCiphertext: encryptedTotp,
                    keyVersion: 1,
                },
            });

            await tx.enrollmentState.create({
                data: {
                    userId: dbUser.id,
                    passwordEnrolled: true,
                },
            });

            await tx.auditLog.create({
                data: {
                    userId: dbUser.id,
                    action: 'USER_REGISTERED',
                    metadata: { method: 'public_registration', assignedRole: 'USER' },
                    ipAddress,
                },
            });

            return dbUser;
        });

        const rawToken = CryptoService.generateSecureToken(32);
        const tokenHash = CryptoService.hashToken(rawToken);

        await prisma.enrollmentToken.create({
            data: {
                userId: user.id,
                tokenHash,
                purpose: 'INITIAL_ENROLLMENT',
                expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
            },
        });

        const qrCode = await QRCode.toDataURL(mfaSecret.otpauth_url!);

        return {
            message: 'User registered successfully',
            userId: user.id,
            role: user.role,
            qrCode,
            enrollmentToken: rawToken,
        };
    }

    /**
     * Secure, one-time, concurrency-safe Primary Administrator bootstrap.
     * Requires explicit server-side BOOTSTRAP_ADMIN_TOKEN configuration.
     */
    async bootstrapPrimaryAdmin(data: unknown, providedBootstrapToken: string | undefined, ipAddress: string = 'unknown') {
        const configuredToken = process.env.BOOTSTRAP_ADMIN_TOKEN;
        if (!configuredToken || configuredToken.length < 16) {
            throw new AppError(403, 'Primary administrator bootstrap is disabled (server bootstrap token not configured).');
        }
        if (!providedBootstrapToken || !CryptoService.constantTimeEqual(providedBootstrapToken, configuredToken)) {
            await logEvent({
                action: 'BOOTSTRAP_ADMIN_UNAUTHORIZED',
                metadata: { ip: ipAddress },
            });
            throw new AppError(403, 'Forbidden: Invalid bootstrap token.');
        }

        const parsed = bootstrapAdminSchema.parse(data);
        const normalizedEmail = parsed.email.trim().toLowerCase();
        const fullName =
            parsed.fullName?.trim() ||
            [parsed.firstName?.trim(), parsed.lastName?.trim()].filter(Boolean).join(' ') ||
            'Primary Administrator';

        const passwordHash = await CryptoService.hashPassword(parsed.password);
        const mfaSecret = speakeasy.generateSecret({
            length: 20,
            name: `BioShield (${normalizedEmail})`,
        });
        const encryptedTotp = CryptoService.encryptTotpSecret(mfaSecret.base32, 1);

        let adminUser;
        try {
            adminUser = await prisma.$transaction(async (tx) => {
                const existingBootstrap = await tx.systemBootstrap.findUnique({ where: { id: 'singleton' } });
                if (existingBootstrap) {
                    throw new AppError(409, 'Conflict: Primary administrator has already been bootstrapped.');
                }

                const existingPrimary = await tx.user.findFirst({ where: { role: 'PRIMARY_ADMIN' } });
                if (existingPrimary) {
                    throw new AppError(409, 'Conflict: A primary administrator account already exists.');
                }

                const existingEmail = await tx.user.findUnique({ where: { email: normalizedEmail } });
                if (existingEmail) {
                    throw new AppError(400, 'User with this email already exists.');
                }

                const createdUser = await tx.user.create({
                    data: {
                        email: normalizedEmail,
                        fullName,
                        passwordHash,
                        role: 'PRIMARY_ADMIN',
                        status: 'ACTIVE',
                        emailVerified: true,
                        mfaEnabled: true,
                    },
                });

                // Singleton primary key enforces atomic one-time execution across concurrent requests
                await tx.systemBootstrap.create({
                    data: {
                        id: 'singleton',
                        primaryAdminId: createdUser.id,
                    },
                });

                await tx.totpSecret.create({
                    data: {
                        userId: createdUser.id,
                        secretCiphertext: encryptedTotp,
                        keyVersion: 1,
                    },
                });

                await tx.enrollmentState.create({
                    data: {
                        userId: createdUser.id,
                        passwordEnrolled: true,
                        recoveryConfigured: true,
                    },
                });

                await tx.auditLog.create({
                    data: {
                        userId: createdUser.id,
                        action: 'PRIMARY_ADMIN_BOOTSTRAPPED',
                        metadata: { email: normalizedEmail, role: 'PRIMARY_ADMIN' },
                        ipAddress,
                    },
                });

                return createdUser;
            });
        } catch (err: any) {
            if (err instanceof AppError) throw err;
            if (err?.code === 'P2002') {
                throw new AppError(409, 'Conflict: Primary administrator bootstrap already completed.');
            }
            throw err;
        }

        const rawToken = CryptoService.generateSecureToken(32);
        const tokenHash = CryptoService.hashToken(rawToken);
        await prisma.enrollmentToken.create({
            data: {
                userId: adminUser.id,
                tokenHash,
                purpose: 'INITIAL_ENROLLMENT',
                expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
            },
        });

        const qrCode = await QRCode.toDataURL(mfaSecret.otpauth_url!);

        return {
            message: 'Primary administrator bootstrapped successfully',
            userId: adminUser.id,
            role: adminUser.role,
            qrCode,
            enrollmentToken: rawToken,
        };
    }

    async login(email: string, password: string, metadata: any) {
        const normalizedEmail = email.trim().toLowerCase();
        const user = await prisma.user.findUnique({ where: { email: normalizedEmail } });

        if (!user) {
            await CryptoService.verifyPassword('$argon2id$v=19$m=65536,t=3,p=1$dummy$dummy', password);
            await logEvent({
                action: 'LOGIN_FAILED',
                userId: undefined,
                metadata: { email: normalizedEmail, reason: 'User not found', ip: metadata.ip },
            });
            throw new AppError(401, 'Invalid credentials');
        }

        if (user.status === 'DISABLED') {
            throw new AppError(403, 'Account disabled');
        }
        if (user.status === 'LOCKED' || (user.lockedUntil && user.lockedUntil > new Date())) {
            throw new AppError(403, 'Account locked');
        }

        const result = await CryptoService.verifyPassword(user.passwordHash, password);

        if (result.valid && (user.status === 'ENROLLMENT_REQUIRED' || user.status === 'RECOVERY_REQUIRED')) {
            const rawToken = CryptoService.generateSecureToken(32);
            const tokenHash = CryptoService.hashToken(rawToken);
            const purpose = user.status === 'RECOVERY_REQUIRED' ? 'MFA_RECOVERY' : 'INITIAL_ENROLLMENT';

            await prisma.enrollmentToken.deleteMany({ where: { userId: user.id } });

            await prisma.enrollmentToken.create({
                data: {
                    userId: user.id,
                    tokenHash,
                    purpose,
                    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
                },
            });

            await logEvent({
                action: 'ENROLLMENT_RECOVERY_STARTED',
                userId: user.id,
                metadata: { email: normalizedEmail, ip: metadata.ip, purpose },
            });

            return {
                requiresEnrollment: true,
                userId: user.id,
                enrollmentToken: rawToken,
            };
        }

        if (!result.valid) {
            const attempts = user.failedAttempts + 1;
            const updateData: any = { failedAttempts: attempts };

            if (attempts >= 5) {
                updateData.lockedUntil = new Date(Date.now() + 15 * 60 * 1000);
                updateData.status = 'LOCKED';
            }

            await prisma.user.update({ where: { id: user.id }, data: updateData });

            await logEvent({
                action: 'LOGIN_FAILED',
                userId: user.id,
                metadata: { email: normalizedEmail, reason: `Invalid password (Attempt ${attempts}/5)`, ip: metadata.ip },
            });
            throw new AppError(401, 'Invalid credentials');
        }

        let newPasswordHash = user.passwordHash;
        if (result.needsRehash) {
            newPasswordHash = await CryptoService.hashPassword(password);
            await logEvent({
                action: 'PASSWORD_REHASHED',
                userId: user.id,
                metadata: { algorithm: 'argon2id' },
            });
        }

        await prisma.user.update({
            where: { id: user.id },
            data: {
                failedAttempts: 0,
                lockedUntil: null,
                status: 'ACTIVE',
                ...(result.needsRehash && { passwordHash: newPasswordHash }),
            },
        });

        // Create Pre-MFA Session with explicit 15-minute expiry
        const clientType = normalizeClientType(metadata.clientType);
        const session = await prisma.authSession.create({
            data: {
                userId: user.id,
                ipAddress: metadata.ip || 'unknown',
                device: metadata.device || 'unknown',
                userAgent: metadata.userAgent,
                clientType,
                deviceId: metadata.deviceId,
                deviceName: metadata.deviceName || metadata.device || `${clientType} Client`,
                status: 'CHALLENGE_REQUIRED',
                mfaRequired: true,
                isSuccessful: false,
                isActive: true,
                expiresAt: new Date(Date.now() + 15 * 60 * 1000),
                lastActivityAt: new Date(),
                riskLevel: 'PENDING',
            },
        });

        await logEvent({
            action: 'PASSWORD_VERIFIED',
            userId: user.id,
            metadata: { sessionId: session.id, ip: metadata.ip },
        });

        return {
            success: true,
            requiresMfa: true,
            sessionId: session.id,
            userId: user.id,
            message: 'Password valid, MFA required.',
        };
    }

    // Generate Final Tokens after successful MFA/Fusion/WebAuthn
    async finalizeSession(
        sessionId: string,
        userId: string,
        trustState: string,
        options?: {
            authMethod?: string;
            assuranceLevel?: 'MULTIFACTOR' | 'HIGH';
            metadata?: Partial<ClientMetadata>;
        }
    ) {
        const user = await prisma.user.findUnique({ where: { id: userId } });
        if (!user) throw new AppError(404, 'User not found');
        if (user.status !== 'ACTIVE') {
            throw new AppError(403, 'Account is not active');
        }

        const existingSession = await prisma.authSession.findUnique({ where: { id: sessionId } });
        if (!existingSession || existingSession.userId !== userId || !existingSession.isActive || existingSession.revokedAt) {
            throw new AppError(403, 'Session is invalid or revoked');
        }
        if (existingSession.expiresAt && existingSession.expiresAt <= new Date()) {
            throw new AppError(401, 'Challenge session has expired');
        }

        const now = new Date();
        const nowSeconds = Math.floor(now.getTime() / 1000);
        const assuranceLevel = options?.assuranceLevel || 'MULTIFACTOR';
        const clientType = normalizeClientType(options?.metadata?.clientType || existingSession.clientType);
        const deviceId = options?.metadata?.deviceId || existingSession.deviceId || undefined;
        const deviceName = options?.metadata?.deviceName || existingSession.deviceName || existingSession.device || undefined;
        const ipAddress = options?.metadata?.ipAddress || existingSession.ipAddress || 'unknown';
        const userAgent = options?.metadata?.userAgent || existingSession.userAgent || undefined;
        const authMethod = options?.authMethod || existingSession.authMethod || 'PASSWORD_BIOMETRIC_TOTP';

        const tokenPayload = {
            id: user.id,
            userId: user.id,
            email: user.email,
            role: user.role,
            sessionId,
            assuranceLevel,
            authTime: nowSeconds,
        };
        const accessToken = generateToken(tokenPayload);
        const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

        await prisma.authSession.update({
            where: { id: sessionId },
            data: {
                status: 'ACTIVE',
                trustState,
                isSuccessful: true,
                expiresAt,
                lastAuthenticatedAt: now,
                lastActivityAt: now,
                isActive: true,
                authMethod,
                clientType,
                deviceId,
                deviceName,
            },
        });

        const issuedRefresh = await RefreshTokenService.issueInitialRefreshToken({
            userId: user.id,
            sessionId,
            clientType,
            deviceId,
            deviceName,
            ipAddress,
            userAgent,
        });

        await logEvent({
            action: 'SESSION_FINALIZED',
            userId: user.id,
            metadata: {
                sessionId,
                authMethod,
                clientType,
                trustState,
            },
            ipAddress,
        });

        return {
            accessToken,
            refreshToken: issuedRefresh.rawToken,
            expiresAt: issuedRefresh.expiresAt,
            sessionId,
            clientType,
            user: tokenPayload,
        };
    }
}
