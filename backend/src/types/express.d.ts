import { Request } from "express";

export interface AuthenticatedPrincipal {
    id: string;
    userId: string;
    sessionId?: string;
    email: string;
    role: string;
    authenticationAssuranceLevel: 'NONE' | 'PARTIAL' | 'MULTIFACTOR' | 'HIGH';
    authenticationTimestamp: number;
    tokenType: 'ACCESS' | 'CHALLENGE' | 'ENROLLMENT';
}

declare global {
    namespace Express {
        interface User extends AuthenticatedPrincipal {}

        interface Request {
            user?: AuthenticatedPrincipal;
            authSession?: any;
        }
    }
}
