export type UserRole = 'USER' | 'ADMIN' | 'PRIMARY_ADMIN';

export type AuthScreen =
  | 'WELCOME'
  | 'LOGIN'
  | 'ENROLLMENT'
  | 'FACE_VERIFY'
  | 'VOICE_VERIFY'
  | 'TOTP_VERIFY'
  | 'RECOVERY_VERIFY'
  | 'RECOVERY_REENROLL'
  | 'DASHBOARD'
  | 'DEVICES'
  | 'SESSIONS'
  | 'ACTIVITY'
  | 'CONSENT'
  | 'SETTINGS';

export interface DesktopDeviceIdentity {
  deviceId: string;
  deviceName: string;
  clientType: 'DESKTOP';
  persistedDpapi: boolean;
}

export interface WindowsPostureSignal {
  osVersion: string;
  secureBoot: string;
  tpmAvailable: string;
  defenderEnabled: string;
  firewallEnabled: string;
  applicationIntegrity: string;
  vaultCapability: string;
  privilegeLevel: string;
}

export interface WebAuthnDesktopReport {
  webview2Origin: string;
  nativePasskeyStatus: string;
  supportedFlows: string[];
  loopbackBindHost: string;
  requiresRpAlignment: boolean;
  reason: string;
  nextImplementationPlan: string[];
}

export interface LoopbackAuthSpikeParams {
  state: string;
  codeVerifierSha256Preview: string;
  codeChallenge: string;
  challengeMethod: string;
  redirectUri: string;
  expiresInSeconds: number;
  bindAddress: string;
}

export interface AuthUser {
  id: string;
  email: string;
  fullName?: string | null;
  role: UserRole;
  status?: string;
  emailVerified?: boolean;
  mfaEnabled?: boolean;
  sessionId?: string;
  authenticationAssuranceLevel?: string;
  authenticationTimestamp?: number;
  clientType?: string;
  authMethod?: string | null;
}

export interface EnrollmentStatus {
  userId: string;
  passwordEnrolled: boolean;
  faceEnrolled: boolean;
  voiceEnrolled: boolean;
  recoveryConfigured: boolean;
}

export interface BiometricConsent {
  faceConsent: boolean;
  voiceConsent: boolean;
  behavioralConsent: boolean;
  continuousCameraConsent: boolean;
  consentVersion: string;
  withdrawnAt: string | null;
}

export interface AuthSessionItem {
  id: string;
  status: string;
  isActive: boolean;
  isCurrent?: boolean;
  clientType: string;
  device: string;
  deviceId?: string | null;
  deviceName?: string | null;
  ipAddress: string;
  userAgent?: string | null;
  authMethod?: string | null;
  trustState?: string | null;
  continuousState?: string;
  lastAuthenticatedAt?: string | null;
  lastActivityAt?: string | null;
  expiresAt?: string | null;
  revokedAt?: string | null;
  revokedReason?: string | null;
  createdAt: string;
}

export interface TrustedDeviceItem {
  id: string;
  deviceName: string;
  clientType: string;
  userAgent?: string | null;
  lastIp?: string | null;
  trustedAt: string;
  lastSeenAt: string;
  revokedAt?: string | null;
}

export interface PasskeyItem {
  id: string;
  deviceName?: string | null;
  credentialDeviceType?: string | null;
  backedUp: boolean;
  lastUsedAt?: string | null;
  revokedAt?: string | null;
  createdAt: string;
}

export interface TimelineEvent {
  id: string;
  timestamp: string;
  type: string;
  status: string;
  description: string;
  riskScore: number;
}

export interface BackendHealthStatus {
  backendReachable: boolean;
  database: string;
  redis: string;
  biometricEngine: string;
  status: string;
}
