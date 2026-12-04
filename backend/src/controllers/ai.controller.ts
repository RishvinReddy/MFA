import { Request, Response, NextFunction } from 'express';
import { localAssistantService } from '../services/localAssistant.service';
import prisma from '../prisma';
import { SystemDiagnosticsService } from '../services/systemDiagnostics.service';

export const checkHealth = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const isAvailable = await localAssistantService.checkHealth();
        if (isAvailable) {
            res.json({ status: 'AVAILABLE' });
        } else {
            res.status(503).json({ status: 'UNAVAILABLE' });
        }
    } catch (err) {
        next(err);
    }
};

export const chat = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { message, history, pageContext } = req.body;

        if (!message) {
            return res.status(400).json({ success: false, message: 'Message is required' });
        }

        // Gather validated authentication context from centralized middleware principal
        let authState = 'PRE-AUTHENTICATION';
        let sessionContext: any = null;
        let enrollmentContext: any = null;
        let recentAuditEvents: any[] = [];

        const principal = req.user;
        const session = req.authSession;
        const userId: string | null = principal?.id || null;

        if (principal?.tokenType === 'ACCESS' && session) {
            authState = session.status === 'ACTIVE' ? 'FULL_AUTHENTICATION' : 'INTERMEDIATE_AUTHENTICATION';
            sessionContext = { status: session.status, isActive: session.isActive };
        } else if (principal?.tokenType === 'CHALLENGE' && session) {
            authState = 'INTERMEDIATE_AUTHENTICATION';
            sessionContext = { status: session.status, isActive: session.isActive };
        } else if (principal?.tokenType === 'ENROLLMENT') {
            authState = 'ENROLLMENT';
        }

        if (userId) {
            enrollmentContext = await prisma.enrollmentState.findUnique({
                where: { userId },
                select: {
                    faceEnrolled: true,
                    voiceEnrolled: true,
                    passwordEnrolled: true,
                    recoveryConfigured: true,
                },
            });

            const logs = await prisma.auditLog.findMany({
                where: { userId },
                orderBy: { createdAt: 'desc' },
                take: 10,
            });

            recentAuditEvents = logs.map((l) => {
                const meta = l.metadata as any;
                return {
                    action: l.action,
                    createdAt: l.createdAt,
                    status: meta?.status || (l.action.includes('FAILED') || l.action.includes('BLOCKED') ? 'FAILED' : 'SUCCESS'),
                };
            });
        }

        const safePageContext = {
            page: typeof pageContext?.page === 'string' ? pageContext.page.slice(0, 100) : 'unknown',
            stage: typeof pageContext?.stage === 'string' ? pageContext.stage.slice(0, 50) : 'unknown',
        };

        const safeContext: any = {
            authenticationState: authState,
            pageContext: safePageContext,
            enrollmentState: enrollmentContext,
            sessionState: sessionContext,
            recentEvents: recentAuditEvents,
        };

        // Host telemetry is only exposed to authenticated administrators
        if (principal?.tokenType === 'ACCESS' && ['ADMIN', 'PRIMARY_ADMIN'].includes(principal.role)) {
            const systemDiagnostics = await SystemDiagnosticsService.runDiagnostics();
            safeContext.hostTelemetry = {
                secureBoot: systemDiagnostics.security.secureBoot.status,
                secureBootConfidence: systemDiagnostics.security.secureBoot.confidence,
                tpm: systemDiagnostics.security.tpm.status,
                tpmConfidence: systemDiagnostics.security.tpm.confidence,
                firewall: systemDiagnostics.security.firewall.status,
                firewallConfidence: systemDiagnostics.security.firewall.confidence,
                defender: {
                    status: systemDiagnostics.security.defender.status,
                    threatCount: systemDiagnostics.security.defender.threats.length,
                },
                diskEncryption: systemDiagnostics.security.diskEncryption.status,
            };
        } else {
            safeContext.hostTelemetry = { status: 'RESTRICTED' };
        }

        const safeHistory = Array.isArray(history)
            ? history
                .filter((item: any) => item && item.sender === 'USER' && typeof item.text === 'string')
                .slice(-20)
                .map((item: any) => ({
                    sender: 'USER',
                    text: item.text.slice(0, 2000),
                }))
            : [];

        const responseText = await localAssistantService.generateChatResponse(message, safeHistory, safeContext);

        res.json({
            success: true,
            message: responseText,
        });
    } catch (err: any) {
        if (err.message === 'SERVER_OFFLINE') {
            return res.status(503).json({ success: false, reason: 'SERVER_OFFLINE', message: 'Local AI server is unreachable.' });
        }
        if (err.message === 'MODEL_UNAVAILABLE') {
            return res.status(503).json({ success: false, reason: 'MODEL_UNAVAILABLE', message: 'Configured AI model is missing.' });
        }
        if (err.message === 'AI_TIMEOUT') {
            return res.status(503).json({ success: false, reason: 'AI_TIMEOUT', message: 'Local AI service timed out.' });
        }
        if (err.message === 'AI_UNAVAILABLE') {
            return res.status(503).json({ success: false, reason: 'AI_UNAVAILABLE', message: 'Local AI service is unavailable.' });
        }

        next(err);
    }
};
