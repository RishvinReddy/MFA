import express from 'express';
import {
    setupTotp,
    verifyTotpSetup,
    rotateTotpOptions,
    rotateTotpVerify,
    revokeTotp,
    verifyLoginTotp,
    sendEmailOtp,
    verifyEmail,
    sendPreRegOtp,
    verifyPreRegOtp,
    generateRecoveryCodesHandler,
    getRecoveryStatusHandler,
    verifyRecoveryCodeHandler,
} from '../controllers/mfa.controller';
import {
    requireChallengeSession,
    requireActiveSession,
    requireActiveSessionOrEnrollmentToken,
    requireRecentAuthentication,
    loginLimiter,
} from '../middleware';

const router = express.Router();

// TOTP Lifecycle
router.post('/totp/setup', requireActiveSessionOrEnrollmentToken, setupTotp);
router.post('/totp/verify', requireActiveSessionOrEnrollmentToken, loginLimiter, verifyTotpSetup);
router.post('/totp/rotate/options', requireActiveSession, requireRecentAuthentication(900), loginLimiter, rotateTotpOptions);
router.post('/totp/rotate/verify', requireActiveSession, requireRecentAuthentication(900), loginLimiter, rotateTotpVerify);
router.post('/totp/revoke', requireActiveSession, requireRecentAuthentication(900), loginLimiter, revokeTotp);
router.post('/totp/verify-login', requireChallengeSession, loginLimiter, verifyLoginTotp);

// Email OTP Lifecycle
router.post('/send-email-code', requireChallengeSession, loginLimiter, sendEmailOtp);
router.post('/verify-email', requireChallengeSession, loginLimiter, verifyEmail);
router.post('/email/send-pre-reg', loginLimiter, sendPreRegOtp);
router.post('/email/verify-pre-reg', loginLimiter, verifyPreRegOtp);

// Account Recovery Codes
router.post('/recovery/generate', requireActiveSessionOrEnrollmentToken, generateRecoveryCodesHandler);
router.get('/recovery/status', requireActiveSession, getRecoveryStatusHandler);
router.post('/recovery/verify', requireChallengeSession, loginLimiter, verifyRecoveryCodeHandler);

export default router;
