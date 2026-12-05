import express, { Request, Response, NextFunction } from 'express';
import dotenv from 'dotenv';
import helmet from 'helmet';
import cors from 'cors';
import routes from './routes';
import { errorHandler, apiLimiter, loginLimiterStore, apiLimiterStore } from './middleware';
import { CryptoService } from './services/crypto.service';
import { requestLogger } from './middlewares/requestLogger';
import { logger } from './utils/logger';
import prisma from './prisma';
import { cacheService } from './services/cache.service';
import { BiometricService } from './services/biometric.service';

dotenv.config();

// 0. Environment Configuration Validation
const requiredConfig = [
    'DATABASE_URL',
    'JWT_SECRET',
    'REFRESH_SECRET',
    'MASTER_KEY_HEX',
    'BIOMETRIC_KEY',
    'BIOMETRIC_SERVICE_URL',
    'BIOMETRIC_API_KEY'
];

for (const key of requiredConfig) {
    if (!process.env[key]) {
        logger.error(`CRITICAL STARTUP FAILURE: Mandatory configuration '${key}' is missing.`);
        process.exit(1);
    }
}

// 1. Hardened Boot Check
try {
    CryptoService.validateCryptoConfig();
} catch (error: any) {
    logger.error(error.message);
    process.exit(1);
}

const app = express();
const port = process.env.PORT || 8080;

// 1. Security Headers (Helmet) & Strict CORS
app.use(helmet({
    referrerPolicy: { policy: 'no-referrer' },
    crossOriginResourcePolicy: { policy: 'same-origin' },
}));
const allowedOrigins = (process.env.CORS_ORIGINS || 'http://localhost:3000,http://localhost:5173,http://localhost:8080,http://localhost:1420,http://tauri.localhost,https://tauri.localhost')
    .split(',')
    .map(o => o.trim())
    .filter(Boolean);
app.use(cors({
    origin: (origin, callback) => {
        if (!origin || allowedOrigins.includes(origin)) {
            callback(null, true);
        } else {
            callback(new Error('Not allowed by CORS'));
        }
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
        'Content-Type',
        'Authorization',
        'x-session-id',
        'x-enrollment-token',
        'x-csrf-token',
        'x-request-id',
        'x-client-type',
        'x-device-id',
        'x-device-name'
    ],
}));

// 2. Body Parsing
app.use(express.json({ limit: '10mb' }) as any);
app.use(express.urlencoded({ extended: true, limit: '1mb' }) as any);

// 3. Request Logging (Audit prep)
app.use(requestLogger);

// 4. API Routes
app.use('/api', apiLimiter, routes);

// 5. Liveness & Dependency-Aware Readiness Probes
app.get('/live', (req, res) => {
    res.status(200).json({ status: 'alive', version: '1.2.0', env: process.env.NODE_ENV || 'development' });
});

app.get('/ready', async (req, res) => {
    let dbReady = false;
    try {
        await prisma.$queryRaw`SELECT 1`;
        dbReady = true;
    } catch {
        dbReady = false;
    }

    const redisHealth = await cacheService.getHealth();
    let biometricReady = false;
    try {
        const bio = await BiometricService.getHealth();
        biometricReady = bio?.status === 'ready';
    } catch {
        biometricReady = false;
    }

    const statusCode = dbReady ? 200 : 503;
    res.status(statusCode).json({
        status: dbReady ? (biometricReady && redisHealth.status === 'CONNECTED' ? 'ready' : 'degraded') : 'unavailable',
        database: dbReady ? 'ready' : 'unavailable',
        redis: redisHealth.status === 'CONNECTED' ? 'ready' : 'fallback_in_memory',
        biometricEngine: biometricReady ? 'ready' : 'unavailable',
    });
});

app.get('/health', async (req, res) => {
    let dbReady = false;
    try {
        await prisma.$queryRaw`SELECT 1`;
        dbReady = true;
    } catch {
        dbReady = false;
    }
    res.status(dbReady ? 200 : 503).json({
        status: dbReady ? 'OK' : 'UNHEALTHY',
        database: dbReady ? 'CONNECTED' : 'UNAVAILABLE',
        version: '1.2.0',
        env: process.env.NODE_ENV || 'development'
    });
});

// 6. Global Error Handler
app.use(errorHandler);

let server: any;
let cleanupTimer: NodeJS.Timeout | null = null;

async function shutdownGracefully(signal: string) {
    logger.info(`${signal} received. Shutting down gracefully...`);
    if (cleanupTimer) {
        clearInterval(cleanupTimer);
        cleanupTimer = null;
    }
    try {
        loginLimiterStore.shutdown();
        apiLimiterStore.shutdown();
        await cacheService.close();
        await prisma.$disconnect();
    } catch (err) {
        logger.error('[Shutdown] Error closing dependencies:', err);
    }
    if (server) {
        server.close(() => {
            logger.info('HTTP server closed');
            (process as any).exit(0);
        });
    } else {
        (process as any).exit(0);
    }
}

if (require.main === module) {
    server = app.listen(port, () => {
        logger.info(`🛡️ BioShield Enterprise Backend listening on port ${port}`);
    });

    // 7. Background Workers (using shared Prisma singleton)
    const startSessionCleanupWorker = () => {
        cleanupTimer = setInterval(async () => {
            try {
                const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
                const result = await prisma.authSession.deleteMany({
                    where: {
                        status: 'TERMINATED',
                        updatedAt: { lt: thirtyDaysAgo }
                    }
                });
                if (result.count > 0) {
                    logger.info(`[Worker] Cleaned up ${result.count} stale TERMINATED sessions.`);
                }
            } catch (err) {
                logger.error('[Worker] Error during session cleanup:', err);
            }
        }, 60 * 60 * 1000);
    };
    startSessionCleanupWorker();

    (process as any).on('SIGTERM', () => void shutdownGracefully('SIGTERM'));
    (process as any).on('SIGINT', () => void shutdownGracefully('SIGINT'));
}

export default app;