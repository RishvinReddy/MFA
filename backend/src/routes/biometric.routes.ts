import express from 'express';
import multer from 'multer';
import {
    registerBiometric,
    verifyBiometric,
    revokeBiometric,
    getBiometricStats,
    validateVoiceSample,
    finalizeVoiceEnrollment,
    getBiometricHealth,
    analyzeBiometricFrame,
    extractFaceFeatures,
} from '../controllers/biometric.controller';
import {
    requireActiveSession,
    requireChallengeSession,
    requireAdministrator,
    requireActiveSessionOrEnrollmentToken,
    requireAuthenticatedContext,
} from '../middleware';

const router = express.Router();
const upload = multer({
    dest: 'uploads/',
    limits: {
        fileSize: 15 * 1024 * 1024, // 15 MB max per file
        files: 31,
    },
});

router.get('/health', getBiometricHealth);

router.post(
    '/analyze-frame',
    requireAuthenticatedContext,
    upload.single('file'),
    analyzeBiometricFrame
);

router.post(
    '/extract-face',
    requireAuthenticatedContext,
    upload.single('file'),
    extractFaceFeatures
);

router.post(
    '/register',
    requireActiveSessionOrEnrollmentToken,
    upload.fields([{ name: 'face', maxCount: 30 }, { name: 'voice', maxCount: 1 }]),
    registerBiometric
);

router.post(
    '/validate-voice-sample',
    requireActiveSessionOrEnrollmentToken,
    upload.fields([{ name: 'voice', maxCount: 1 }]),
    validateVoiceSample
);

router.post(
    '/finalize-voice-enrollment',
    requireActiveSessionOrEnrollmentToken,
    finalizeVoiceEnrollment
);

router.post(
    '/verify',
    requireChallengeSession,
    upload.fields([{ name: 'face', maxCount: 30 }, { name: 'voice', maxCount: 1 }]),
    verifyBiometric
);

router.post('/revoke', requireActiveSession, revokeBiometric);

// Admin only route for analytics
router.get('/stats', requireActiveSession, requireAdministrator, getBiometricStats);

export default router;
