import prisma from '../prisma';
import { logger, redact } from '../utils/logger';
import { metricsService } from './metrics.service';

export interface AuditLogEntry {
    userId?: string;
    action: string;
    metadata?: any;
    ipAddress?: string;
}

/**
 * Logs a security event with automatic sensitive-field redaction
 */
export async function logEvent(entry: AuditLogEntry) {
    const { userId, action, metadata, ipAddress } = entry;
    const sanitizedMetadata = metadata ? redact(metadata) : {};

    if (action.includes('FAILED') || action.includes('DENIED') || action.includes('LOCKED') || action.includes('UNAUTHORIZED')) {
        metricsService.recordAuthOutcome(false);
    } else if (action.includes('LOGIN_SUCCESS') || action.includes('VERIFIED') || action.includes('AUTHENTICATED')) {
        metricsService.recordAuthOutcome(true);
    }

    try {
        await prisma.auditLog.create({
            data: {
                userId,
                action,
                metadata: sanitizedMetadata,
                ...(ipAddress ? { ipAddress } : {})
            }
        });
        logger.info(`[AUDIT] Action: ${action}, User: ${userId || 'System'}`, { action, userId, metadata: sanitizedMetadata });
    } catch (error) {
        logger.error('Failed to write audit log:', error);
    }
}
