import crypto from 'crypto';
import { Request, Response } from 'express';
import { CryptoService } from '../services/crypto.service';

export type ClientType = 'WEB' | 'DESKTOP' | 'EXTENSION' | 'MOBILE';

const ALLOWED_CLIENT_TYPES = new Set<ClientType>(['WEB', 'DESKTOP', 'EXTENSION', 'MOBILE']);

export const REFRESH_COOKIE_NAME = 'bs_refresh';
export const CSRF_COOKIE_NAME = 'bs_csrf';

export interface ClientMetadata {
    clientType: ClientType;
    deviceId?: string;
    deviceName?: string;
    ipAddress: string;
    userAgent: string;
}

export function normalizeClientType(raw?: unknown): ClientType {
    if (typeof raw === 'string') {
        const upper = raw.trim().toUpperCase() as ClientType;
        if (ALLOWED_CLIENT_TYPES.has(upper)) {
            return upper;
        }
    }
    return 'WEB';
}

export function extractClientMetadata(req: Request): ClientMetadata {
    const headerClient = req.headers['x-client-type'];
    const bodyClient = (req.body && typeof req.body === 'object') ? (req.body as any).clientType : undefined;
    const clientType = normalizeClientType(headerClient ?? bodyClient);

    const rawDeviceId = (req.headers['x-device-id'] as string | undefined) || (req.body?.deviceId as string | undefined);
    const rawDeviceName =
        (req.headers['x-device-name'] as string | undefined) ||
        (req.body?.deviceName as string | undefined) ||
        (req.body?.deviceFingerprint as string | undefined);

    const userAgent = (req.headers['user-agent'] as string | undefined) || 'unknown';
    const ipAddress = req.ip || req.socket?.remoteAddress || 'unknown';

    return {
        clientType,
        deviceId: rawDeviceId ? String(rawDeviceId).slice(0, 128) : undefined,
        deviceName: rawDeviceName ? String(rawDeviceName).slice(0, 128) : `${clientType} Client`,
        ipAddress: String(ipAddress).slice(0, 64),
        userAgent: String(userAgent).slice(0, 512),
    };
}

export function parseCookies(req: Request): Record<string, string> {
    const header = req.headers.cookie;
    const cookies: Record<string, string> = {};
    if (!header || typeof header !== 'string') {
        return cookies;
    }

    for (const part of header.split(';')) {
        const idx = part.indexOf('=');
        if (idx <= 0) continue;
        const name = part.slice(0, idx).trim();
        const val = part.slice(idx + 1).trim();
        if (!name) continue;
        try {
            cookies[name] = decodeURIComponent(val);
        } catch {
            cookies[name] = val;
        }
    }
    return cookies;
}

export function issueCsrfToken(): string {
    return crypto.randomBytes(24).toString('hex');
}

export function verifyCsrfDoubleSubmit(req: Request): boolean {
    const cookies = parseCookies(req);
    const cookieToken = cookies[CSRF_COOKIE_NAME];
    const headerToken = req.headers['x-csrf-token'];

    if (!cookieToken || typeof headerToken !== 'string' || !headerToken) {
        return false;
    }
    return CryptoService.constantTimeEqual(cookieToken, headerToken);
}

export function setRefreshAuthCookies(res: Response, refreshToken: string, maxAgeMs: number = 7 * 24 * 60 * 60 * 1000): string {
    const isProduction = process.env.NODE_ENV === 'production';
    const csrfToken = issueCsrfToken();

    res.cookie(REFRESH_COOKIE_NAME, refreshToken, {
        httpOnly: true,
        sameSite: 'lax',
        secure: isProduction,
        path: '/api/auth',
        maxAge: maxAgeMs,
    });

    res.cookie(CSRF_COOKIE_NAME, csrfToken, {
        httpOnly: false,
        sameSite: 'lax',
        secure: isProduction,
        path: '/',
        maxAge: maxAgeMs,
    });

    return csrfToken;
}

export function clearRefreshAuthCookies(res: Response): void {
    const isProduction = process.env.NODE_ENV === 'production';
    res.clearCookie(REFRESH_COOKIE_NAME, {
        httpOnly: true,
        sameSite: 'lax',
        secure: isProduction,
        path: '/api/auth',
    });
    res.clearCookie(CSRF_COOKIE_NAME, {
        httpOnly: false,
        sameSite: 'lax',
        secure: isProduction,
        path: '/',
    });
}

export function buildTokenResponsePayload(tokens: {
    accessToken: string;
    refreshToken: string;
    expiresAt: Date;
    sessionId: string;
    clientType: ClientType;
    user: any;
    csrfToken?: string;
    extra?: Record<string, any>;
}) {
    const base: Record<string, any> = {
        success: true,
        status: 'ACTIVE',
        sessionId: tokens.sessionId,
        accessToken: tokens.accessToken,
        expiresAt: tokens.expiresAt,
        clientType: tokens.clientType,
        tokenTransport: tokens.clientType === 'WEB' ? 'COOKIE' : 'BODY',
        user: tokens.user,
        ...(tokens.extra || {}),
    };

    if (tokens.clientType === 'WEB') {
        if (tokens.csrfToken) {
            base.csrfToken = tokens.csrfToken;
        }
    } else {
        base.refreshToken = tokens.refreshToken;
    }

    return base;
}

export function sendSessionTokens(
    res: Response,
    tokens: {
        accessToken: string;
        refreshToken: string;
        expiresAt: Date;
        sessionId: string;
        clientType: ClientType;
        user: any;
    },
    extra?: Record<string, any>
): Response {
    let csrfToken: string | undefined;
    if (tokens.clientType === 'WEB') {
        csrfToken = setRefreshAuthCookies(res, tokens.refreshToken);
    }
    return res.json(buildTokenResponsePayload({ ...tokens, csrfToken, extra }));
}
