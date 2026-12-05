import express from 'express';
import multer from 'multer';
import { analyzeAlert } from '../controllers/forensic.controller';
import { requireActiveSession, requirePrivilegedAction } from '../middleware';

const router = express.Router();
const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 15 * 1024 * 1024, // 15 MB max forensic artifact
        files: 1,
    },
});

router.use(requireActiveSession);

router.post('/analyze-alert', requirePrivilegedAction, upload.single('file'), analyzeAlert);

export default router;
