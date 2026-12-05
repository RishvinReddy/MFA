import { Request, Response, NextFunction } from 'express';
import { AppError } from '../middleware';
import { logEvent } from '../services/audit.service';

export const decryptVaultDocument = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const rawDocId = req.body?.documentId;
        if (typeof rawDocId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(rawDocId.trim())) {
            throw new AppError(400, 'Validation Error: documentId must be an alphanumeric identifier (1-64 chars)');
        }
        const documentId = rawDocId.trim();
        const userId = (req as any).user?.id;

        await logEvent({
            action: 'VAULT_DOCUMENT_DECRYPTED',
            userId: userId,
            ipAddress: req.ip,
            metadata: { documentId, status: 'UNLOCKED', isSimulated: true }
        });

        res.json({
            success: true,
            data: {
                documentId,
                decryptedContent: 'Simulated decrypted payload stub (desktop TPM integration pending Checkpoint 6)',
                status: 'UNLOCKED',
                isSimulated: true
            }
        });
    } catch (err) {
        next(err);
    }
};
