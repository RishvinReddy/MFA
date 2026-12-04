import express from 'express';
import {
    generateRegistrationOptionsHandler,
    verifyRegistrationHandler,
    generateAuthenticationOptionsHandler,
    verifyAuthenticationHandler,
    listCredentialsHandler,
    revokeCredentialHandler,
} from '../controllers/webauthn.controller';
import {
    requireActiveSession,
    requireActiveSessionOrEnrollmentToken,
    requireChallengeSession,
    requireRecentAuthentication,
    loginLimiter,
} from '../middleware';

const router = express.Router();

router.post('/register/options', requireActiveSessionOrEnrollmentToken, generateRegistrationOptionsHandler);
router.post('/register/verify', requireActiveSessionOrEnrollmentToken, verifyRegistrationHandler);

router.post('/authenticate/options', requireChallengeSession, generateAuthenticationOptionsHandler);
router.post('/authenticate/verify', requireChallengeSession, loginLimiter, verifyAuthenticationHandler);

router.get('/credentials', requireActiveSession, listCredentialsHandler);
router.delete('/credentials/:credentialId', requireActiveSession, requireRecentAuthentication(900), revokeCredentialHandler);

export { router as webAuthnRoutes };
export default router;
