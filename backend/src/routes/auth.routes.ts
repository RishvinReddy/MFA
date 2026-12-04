import express from 'express';
import { register, bootstrapAdmin, login, logout, me, getMyAuditLogs, getMyAiTelemetry, refreshToken, getSessionStatus, getEnrollmentStatus, continuousVerify, generateLivenessChallenge } from '../controllers/auth.controller';
import { requireActiveSession, requireActiveSessionOrEnrollmentToken, requireAuthenticatedContext, loginLimiter } from '../middleware';
import multer from 'multer';

const router = express.Router();
const upload = multer({
    dest: 'uploads/',
    limits: { fileSize: 10 * 1024 * 1024, files: 1 }
});

router.post('/bootstrap-admin', loginLimiter, bootstrapAdmin);
router.post('/register', loginLimiter, register);
router.post('/login', loginLimiter, login);
router.post('/refresh', refreshToken);
router.get('/session-status', getSessionStatus);
router.get('/enrollment-status', requireActiveSessionOrEnrollmentToken, getEnrollmentStatus);

// Challenge generation supports enrollment token, pre-JWT challenge session, or authenticated session
router.post('/generate-challenge', requireAuthenticatedContext, generateLivenessChallenge);

router.use(requireActiveSession);

router.post('/logout', logout);
router.post('/continuous-verify', upload.single('face'), continuousVerify);
router.get('/me', me);
router.get('/audit', getMyAuditLogs);
router.get('/ai-telemetry', getMyAiTelemetry);

export default router;
