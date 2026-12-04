import { Router } from 'express';
import { chat, checkHealth } from '../controllers/ai.controller';
import { apiLimiter, requireAuthenticatedContext } from '../middleware';

const router = Router();

router.get('/health', checkHealth);
router.post('/chat', apiLimiter, requireAuthenticatedContext, chat);

export default router;
