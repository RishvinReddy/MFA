import { CryptoService } from "../services/crypto.service";

/**
 * Encrypts sensitive string data using authenticated AES-256-GCM via CryptoService.
 */
export function encrypt(text: string): string {
    return CryptoService.encryptSecret(text, "kms", 1);
}

/**
 * Decrypts AES-256-GCM payloads via CryptoService.
 */
export function decrypt(text: string): string {
    return CryptoService.decryptSecret(text, "kms");
}
