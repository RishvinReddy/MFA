import crypto from "crypto";
import argon2 from "argon2";
import bcrypt from "bcrypt";

const ALGORITHM = "aes-256-gcm";
const KNOWN_PLACEHOLDER_KEYS = new Set([
    "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
    "your-32-byte-hex-encoded-secure-key-here-must-be-changed",
    "0000000000000000000000000000000000000000000000000000000000000000",
]);
const WEAK_SECRETS = new Set([
    "supersecret",
    "superrefreshsecret",
    "super_refresh_secret_key_change_in_prod",
    "changeme",
    "secret",
]);

export type EncryptionPurpose = "totp" | "biometric" | "kms";

export class CryptoService {
    /**
     * Strictly validates cryptographic configuration on startup. Fails closed if invalid.
     */
    static validateCryptoConfig(): void {
        this.validateBiometricKey();
        this.validateMasterKey();
        this.validateJwtSecrets();
    }

    /**
     * Strictly validates the biometric key. Fails closed (throws) if invalid.
     * Must be called during application startup (e.g., in index.ts).
     */
    static validateBiometricKey(): void {
        const key = process.env.BIOMETRIC_KEY;
        if (!key) {
            throw new Error("FATAL: BIOMETRIC_KEY is not defined in environment variables. Refusing to start.");
        }
        if (!/^[0-9a-fA-F]{64}$/.test(key)) {
            throw new Error("FATAL: BIOMETRIC_KEY must be exactly 64 hex characters (32 bytes).");
        }
        if (KNOWN_PLACEHOLDER_KEYS.has(key.toLowerCase())) {
            throw new Error("FATAL: Default/hardcoded BIOMETRIC_KEY detected. Refusing to start.");
        }
        const buffer = Buffer.from(key, "hex");
        if (buffer.length !== 32) {
            throw new Error("FATAL: BIOMETRIC_KEY could not be parsed into 32 bytes.");
        }
    }

    static validateMasterKey(): void {
        const key = process.env.MASTER_KEY_HEX;
        if (!key) {
            throw new Error("FATAL: MASTER_KEY_HEX is not defined in environment variables. Refusing to start.");
        }
        if (!/^[0-9a-fA-F]{64}$/.test(key)) {
            throw new Error("FATAL: MASTER_KEY_HEX must be exactly 64 hex characters (32 bytes).");
        }
        if (KNOWN_PLACEHOLDER_KEYS.has(key.toLowerCase())) {
            throw new Error("FATAL: Default/hardcoded MASTER_KEY_HEX detected. Refusing to start.");
        }
    }

    static validateJwtSecrets(): void {
        const jwtSecret = process.env.JWT_SECRET;
        const refreshSecret = process.env.REFRESH_SECRET;
        if (!jwtSecret) {
            throw new Error("FATAL: JWT_SECRET is not defined in environment variables. Refusing to start.");
        }
        if (!refreshSecret) {
            throw new Error("FATAL: REFRESH_SECRET is not defined in environment variables. Refusing to start.");
        }
        if (process.env.NODE_ENV === "production") {
            if (jwtSecret.length < 32 || WEAK_SECRETS.has(jwtSecret)) {
                throw new Error("FATAL: Weak or default JWT_SECRET is not allowed in production.");
            }
            if (refreshSecret.length < 32 || WEAK_SECRETS.has(refreshSecret)) {
                throw new Error("FATAL: Weak or default REFRESH_SECRET is not allowed in production.");
            }
            if (jwtSecret === refreshSecret) {
                throw new Error("FATAL: JWT_SECRET and REFRESH_SECRET must be distinct in production.");
            }
        }
    }

    private static getBiometricKeyBuffer(): Buffer {
        const key = process.env.BIOMETRIC_KEY;
        if (!key || !/^[0-9a-fA-F]{64}$/.test(key)) {
            throw new Error("BIOMETRIC_KEY is invalid or missing.");
        }
        return Buffer.from(key, "hex");
    }

    private static getMasterKeyBuffer(): Buffer {
        const key = process.env.MASTER_KEY_HEX;
        if (!key || !/^[0-9a-fA-F]{64}$/.test(key)) {
            throw new Error("MASTER_KEY_HEX is invalid or missing.");
        }
        return Buffer.from(key, "hex");
    }

    private static deriveKey(purpose: EncryptionPurpose, keyVersion: number): Buffer {
        if (purpose === "biometric") {
            // Preserve compatibility with existing biometric templates while supporting versioned HKDF if rotated
            if (keyVersion === 1) {
                return this.getBiometricKeyBuffer();
            }
            return Buffer.from(
                crypto.hkdfSync(
                    "sha256",
                    this.getBiometricKeyBuffer(),
                    Buffer.alloc(0),
                    Buffer.from(`bioshield:biometric:v${keyVersion}`),
                    32
                )
            );
        }

        const masterKey = this.getMasterKeyBuffer();
        return Buffer.from(
            crypto.hkdfSync(
                "sha256",
                masterKey,
                Buffer.alloc(0),
                Buffer.from(`bioshield:${purpose}:v${keyVersion}`),
                32
            )
        );
    }

    /**
     * Hashes a password using Argon2id.
     */
    static async hashPassword(password: string): Promise<string> {
        return await argon2.hash(password, {
            type: argon2.argon2id,
            memoryCost: 2 ** 16, // 64 MB
            timeCost: 3,
            parallelism: 1,
        });
    }

    /**
     * Verifies a password against a hash, supporting seamless bcrypt -> Argon2id migration.
     */
    static async verifyPassword(
        hash: string,
        plain: string
    ): Promise<{ valid: boolean; algorithm: "bcrypt" | "argon2id" | "unknown"; needsRehash: boolean }> {
        try {
            if (hash.startsWith("$2a$") || hash.startsWith("$2b$") || hash.startsWith("$2y$")) {
                const valid = await bcrypt.compare(plain, hash);
                return { valid, algorithm: "bcrypt", needsRehash: valid };
            }
            if (hash.startsWith("$argon2")) {
                const valid = await argon2.verify(hash, plain);
                return { valid, algorithm: "argon2id", needsRehash: false };
            }
            return { valid: false, algorithm: "unknown", needsRehash: false };
        } catch {
            return { valid: false, algorithm: "unknown", needsRehash: false };
        }
    }

    /**
     * Encrypts sensitive data using AES-256-GCM with a unique 96-bit nonce and key versioning.
     * Format: v2:gcm:<keyVersion>:<ivHex>:<authTagHex>:<ciphertextHex>
     */
    static encryptSecret(plaintext: string, purpose: EncryptionPurpose = "totp", keyVersion: number = 1): string {
        const keyBuffer = this.deriveKey(purpose, keyVersion);
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv(ALGORITHM, keyBuffer, iv);
        cipher.setAAD(Buffer.from(`${purpose}:v${keyVersion}`, "utf8"));

        let encrypted = cipher.update(plaintext, "utf8", "hex");
        encrypted += cipher.final("hex");
        const authTag = cipher.getAuthTag().toString("hex");

        return `v2:gcm:${keyVersion}:${iv.toString("hex")}:${authTag}:${encrypted}`;
    }

    /**
     * Decrypts AES-256-GCM payloads (supports v2:gcm:<ver>:... and legacy v1:gcm:<iv>:<tag>:<ct>).
     */
    static decryptSecret(payload: string, purpose: EncryptionPurpose = "totp"): string {
        if (!payload || typeof payload !== "string") {
            throw new Error("Invalid encrypted payload");
        }
        const parts = payload.split(":");

        if (parts.length === 6 && parts[0] === "v2" && parts[1] === "gcm") {
            const keyVersion = parseInt(parts[2], 10);
            if (!Number.isInteger(keyVersion) || keyVersion < 1) {
                throw new Error("Unsupported key version");
            }
            const iv = Buffer.from(parts[3], "hex");
            const authTag = Buffer.from(parts[4], "hex");
            const encryptedText = parts[5];
            const keyBuffer = this.deriveKey(purpose, keyVersion);

            const decipher = crypto.createDecipheriv(ALGORITHM, keyBuffer, iv);
            decipher.setAAD(Buffer.from(`${purpose}:v${keyVersion}`, "utf8"));
            decipher.setAuthTag(authTag);

            let decrypted = decipher.update(encryptedText, "hex", "utf8");
            decrypted += decipher.final("utf8");
            return decrypted;
        }

        // Backward-compatible support for existing v1:gcm:<iv>:<authTag>:<ciphertext> records
        // (BiometricProfile templates and legacy User.mfaSecretEnc encrypted with BIOMETRIC_KEY)
        if (parts.length === 5 && parts[0] === "v1" && parts[1] === "gcm") {
            const iv = Buffer.from(parts[2], "hex");
            const authTag = Buffer.from(parts[3], "hex");
            const encryptedText = parts[4];
            const keyBuffer = this.getBiometricKeyBuffer();

            const decipher = crypto.createDecipheriv(ALGORITHM, keyBuffer, iv);
            decipher.setAuthTag(authTag);
            let decrypted = decipher.update(encryptedText, "hex", "utf8");
            decrypted += decipher.final("utf8");
            return decrypted;
        }

        throw new Error("Invalid encrypted data format or unsupported version/algorithm");
    }

    static encryptTotpSecret(secret: string, keyVersion: number = 1): string {
        return this.encryptSecret(secret, "totp", keyVersion);
    }

    static decryptTotpSecret(payload: string): string {
        return this.decryptSecret(payload, "totp");
    }

    /**
     * Encrypts biometric template embeddings for protected database storage using AES-256-GCM.
     */
    static encryptTemplate(data: string): string {
        const keyBuffer = this.getBiometricKeyBuffer();
        const iv = crypto.randomBytes(12);

        const cipher = crypto.createCipheriv(ALGORITHM, keyBuffer, iv);
        let encrypted = cipher.update(data, "utf8", "hex");
        encrypted += cipher.final("hex");
        const authTag = cipher.getAuthTag().toString("hex");

        return `v1:gcm:${iv.toString("hex")}:${authTag}:${encrypted}`;
    }

    /**
     * Decrypts biometric template embeddings using AES-256-GCM.
     */
    static decryptTemplate(data: string): string {
        return this.decryptSecret(data, "biometric");
    }

    /**
     * Generates a cryptographically secure random hex token.
     */
    static generateSecureToken(bytes: number = 32): string {
        return crypto.randomBytes(bytes).toString("hex");
    }

    /**
     * Generates a cryptographically secure numeric OTP string.
     */
    static generateNumericOtp(digits: number = 6): string {
        const min = Math.pow(10, digits - 1);
        const max = Math.pow(10, digits);
        return crypto.randomInt(min, max).toString();
    }

    /**
     * Computes SHA-256 hex digest for token storage.
     */
    static hashToken(token: string): string {
        return crypto.createHash("sha256").update(token, "utf8").digest("hex");
    }

    /**
     * Constant-time string comparison via fixed-length SHA-256 digests to avoid length leaks.
     */
    static constantTimeEqual(a: string, b: string): boolean {
        if (typeof a !== "string" || typeof b !== "string") {
            return false;
        }
        const hashA = crypto.createHash("sha256").update(a, "utf8").digest();
        const hashB = crypto.createHash("sha256").update(b, "utf8").digest();
        return crypto.timingSafeEqual(hashA, hashB);
    }
}
