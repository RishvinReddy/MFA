import path from 'path';
import { Request, Response, NextFunction } from 'express';
import { AppError } from '../middleware';
import { logEvent } from '../services/audit.service';
import { analyzeForensicSample } from '../biometrics';
import { BiometricService } from '../services/biometric.service';

export const analyzeAlert = async (req: Request, res: Response, next: NextFunction) => {
    try {
        if (!req.file || !req.file.buffer) {
            throw new AppError(400, 'Forensic evidence file is required');
        }

        const safeName = path.basename(req.file.originalname || 'evidence.bin').replace(/[^a-zA-Z0-9._-]/g, '_');
        const mime = (req.file.mimetype || '').toLowerCase();
        const kind: 'IMAGE' | 'AUDIO' | null = mime.startsWith('image/')
            ? 'IMAGE'
            : mime.startsWith('audio/')
              ? 'AUDIO'
              : null;

        if (!kind) {
            throw new AppError(415, 'Unsupported forensic media type (only verified image/* or audio/* supported)');
        }

        const sigCheck = BiometricService.validateBufferSignature(req.file.buffer.subarray(0, 16), req.file.buffer.length, kind);
        if (!sigCheck.valid) {
            throw new AppError(400, sigCheck.reason || 'Invalid forensic file signature');
        }

        const analysis = analyzeForensicSample(req.file.buffer, {
            filename: safeName,
            mimeType: req.file.mimetype,
        });

        await logEvent({
            userId: (req as any).user?.id,
            action: 'FORENSIC_EVIDENCE_INGESTED',
            ipAddress: req.ip,
            metadata: {
                sha256: analysis.chainOfCustody.sha256,
                byteLength: analysis.chainOfCustody.byteLength,
                sanitizedFilename: analysis.chainOfCustody.sanitizedFilename,
                mimeType: analysis.chainOfCustody.mimeType,
                verificationStatus: analysis.verificationStatus,
            },
        });

        res.json({ success: true, data: analysis });
    } catch (err) {
        next(err);
    }
};
