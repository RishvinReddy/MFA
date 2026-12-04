// BioShield Secure Vault Interface
// Authoritative biometric templates are stored encrypted-at-rest (AES-256-GCM) on the backend.
// Browser localStorage cannot provide cryptographic template protection, so local vault storage
// is intentionally disabled until a native platform secure enclave / TPM bridge is available.

export interface BiometricTemplateRecord {
    id: string;
    profileId: string;
    modality: 'FACE' | 'VOICE' | 'PALM' | 'BEHAVIORAL';
    modelId: string;
    modelVersion: string;
    templateCiphertext: string;
    nonce: string;
    enrollmentQuality: number;
    createdAt: string;
    updatedAt: string;
}

const LEGACY_VAULT_STORAGE_KEY = 'bioshield_secure_vault_db';

function purgeLegacyInsecureVault(): void {
    try {
        if (typeof localStorage !== 'undefined') {
            localStorage.removeItem(LEGACY_VAULT_STORAGE_KEY);
        }
    } catch {
        // Ignore storage access errors
    }
}

purgeLegacyInsecureVault();

export const biometricVault = {
    isSupported(): boolean {
        return false;
    },

    saveTemplate(): BiometricTemplateRecord {
        purgeLegacyInsecureVault();
        throw new Error('SECURE_VAULT_UNAVAILABLE: Local browser biometric template storage is disabled; use backend encrypted storage or native platform secure storage.');
    },

    getDecryptedReference(): number[] | null {
        purgeLegacyInsecureVault();
        return null;
    },

    getTemplateMetadata(): Omit<BiometricTemplateRecord, 'templateCiphertext'> | null {
        purgeLegacyInsecureVault();
        return null;
    },

    isEnrolled(): boolean {
        purgeLegacyInsecureVault();
        return false;
    },

    revokeTemplate(): boolean {
        purgeLegacyInsecureVault();
        return false;
    },

    clearAll(): void {
        purgeLegacyInsecureVault();
    }
};
