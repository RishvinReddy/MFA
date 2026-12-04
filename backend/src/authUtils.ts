import jwt from 'jsonwebtoken';
import { CryptoService } from './services/crypto.service';

const JWT_SECRET = process.env.JWT_SECRET;
const REFRESH_SECRET = process.env.REFRESH_SECRET;
const JWT_ALGORITHM: jwt.Algorithm = 'HS256';
const JWT_ISSUER = process.env.JWT_ISSUER || 'bioshield-mfa';
const JWT_AUDIENCE = process.env.JWT_AUDIENCE || 'bioshield-clients';

if (!JWT_SECRET) {
    throw new Error('CRITICAL: JWT_SECRET environment variable is missing.');
}
if (!REFRESH_SECRET) {
    throw new Error('CRITICAL: REFRESH_SECRET environment variable is missing.');
}

export interface TokenPayload {
    id: string;
    userId?: string;
    email: string;
    role: string;
    sessionId?: string;
    assuranceLevel?: 'NONE' | 'PARTIAL' | 'MULTIFACTOR' | 'HIGH';
    authTime?: number;
}

export const generateToken = (payload: TokenPayload): string => {
    const claims: TokenPayload = {
        id: payload.id,
        userId: payload.userId || payload.id,
        email: payload.email,
        role: payload.role,
        sessionId: payload.sessionId,
        assuranceLevel: payload.assuranceLevel || 'MULTIFACTOR',
        authTime: payload.authTime || Math.floor(Date.now() / 1000),
    };
    return jwt.sign(claims, JWT_SECRET, {
        expiresIn: '15m',
        algorithm: JWT_ALGORITHM,
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
    });
};

export const generateRefreshToken = (payload: TokenPayload): string => {
    const claims: TokenPayload = {
        id: payload.id,
        userId: payload.userId || payload.id,
        email: payload.email,
        role: payload.role,
        sessionId: payload.sessionId,
        assuranceLevel: payload.assuranceLevel || 'MULTIFACTOR',
        authTime: payload.authTime || Math.floor(Date.now() / 1000),
    };
    return jwt.sign(claims, REFRESH_SECRET, {
        expiresIn: '7d',
        algorithm: JWT_ALGORITHM,
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
    });
};

export const verifyToken = (token: string): TokenPayload | null => {
    try {
        const decoded = jwt.verify(token, JWT_SECRET, {
            algorithms: [JWT_ALGORITHM],
            issuer: JWT_ISSUER,
            audience: JWT_AUDIENCE,
        }) as TokenPayload;
        if (!decoded || (!decoded.id && !decoded.userId)) {
            return null;
        }
        return {
            ...decoded,
            id: decoded.id || decoded.userId!,
            userId: decoded.userId || decoded.id,
        };
    } catch {
        return null;
    }
};

export const verifyRefreshToken = (token: string): TokenPayload | null => {
    try {
        const decoded = jwt.verify(token, REFRESH_SECRET, {
            algorithms: [JWT_ALGORITHM],
            issuer: JWT_ISSUER,
            audience: JWT_AUDIENCE,
        }) as TokenPayload;
        if (!decoded || (!decoded.id && !decoded.userId)) {
            return null;
        }
        return {
            ...decoded,
            id: decoded.id || decoded.userId!,
            userId: decoded.userId || decoded.id,
        };
    } catch {
        return null;
    }
};

export const hashPassword = async (password: string): Promise<string> => {
    return CryptoService.hashPassword(password);
};

export const comparePassword = async (password: string, hash: string): Promise<boolean> => {
    const result = await CryptoService.verifyPassword(hash, password);
    return result.valid;
};

export const hashRefreshToken = (token: string): string => {
    return CryptoService.hashToken(token);
};
