import express from 'express';
import multer from 'multer';
import {
    registerBiometric,
    verifyBiometric,
    revokeBiometric,
    deleteBiometricData,
    getBiometricConsent,
    updateBiometricConsent,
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
    requireRecentAuthentication,
    loginLimiter,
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
router.get('/consent', requireActiveSessionOrEnrollmentToken, getBiometricConsent);
router.put('/consent', requireActiveSessionOrEnrollmentToken, updateBiometricConsent);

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
    loginLimiter,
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
    loginLimiter,
    upload.fields([{ name: 'face', maxCount: 30 }, { name: 'voice', maxCount: 1 }]),
    verifyBiometric
);

router.post('/revoke', requireActiveSession, requireRecentAuthentication(900), revokeBiometric);
router.delete('/profile', requireActiveSession, requireRecentAuthentication(900), deleteBiometricData);

// Admin only route for analytics
router.get('/stats', requireActiveSession, requireAdministrator, getBiometricStats);

export default router;
