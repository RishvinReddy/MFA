import Redis from 'ioredis';
import { logger } from '../utils/logger';

class CacheService {
    private client: Redis | null = null;
    public isConnected: boolean = false;
    private isClosed: boolean = false;
    private lastLogTime: number = 0;

    private logThrottled(level: 'warn' | 'error', msg: string, detail?: string) {
        const now = Date.now();
        if (now - this.lastLogTime >= 60_000) {
            this.lastLogTime = now;
            if (level === 'error') {
                logger.error(msg, detail ? { detail } : undefined);
            } else {
                logger.warn(msg, detail ? { detail } : undefined);
            }
        }
    }

    constructor() {
        if (process.env.NODE_ENV === 'test' && process.env.REDIS_AVAILABLE !== 'true') {
            // In unit tests without REDIS_AVAILABLE=true, keep client offline safely
            this.client = null;
            this.isConnected = false;
            return;
        }
        this.initClient(process.env.REDIS_URL || 'redis://localhost:6379');
    }

    initClient(redisUrl: string = process.env.REDIS_URL || 'redis://localhost:6379'): void {
        if (this.client) {
            return;
        }
        this.isClosed = false;
        try {
            this.client = new Redis(redisUrl, {
                maxRetriesPerRequest: 1,
                connectTimeout: 3000,
                commandTimeout: 2500,
                enableOfflineQueue: false,
                retryStrategy: (times) => {
                    const delay = Math.min(times * 250, 5_000);
                    return delay;
                }
            });

            this.client.on('ready', () => {
                this.isConnected = true;
                this.lastLogTime = 0;
                logger.info('[CacheService] Connected and ready on Redis');
            });

            this.client.on('error', (err) => {
                this.isConnected = false;
                if (!this.isClosed) {
                    this.logThrottled('error', '[CacheService] Redis connection error (using authoritative DB + in-memory fallback):', err.message);
                }
            });

            this.client.on('close', () => {
                this.isConnected = false;
                if (!this.isClosed) {
                    this.logThrottled('warn', '[CacheService] Redis connection closed (degraded fallback mode active)');
                }
            });

        } catch (error: any) {
            logger.error('[CacheService] Failed to initialize Redis:', error.message);
            this.client = null;
            this.isConnected = false;
        }
    }

    async getHealth(): Promise<{ status: 'CONNECTED' | 'DISCONNECTED'; latencyMs: number | null }> {
        if (!this.client || !this.isConnected) {
            return { status: 'DISCONNECTED', latencyMs: null };
        }
        const t0 = Date.now();
        try {
            const pong = await this.client.ping();
            return {
                status: pong === 'PONG' ? 'CONNECTED' : 'DISCONNECTED',
                latencyMs: Date.now() - t0,
            };
        } catch {
            this.isConnected = false;
            return { status: 'DISCONNECTED', latencyMs: null };
        }
    }

    async invalidatePrefix(prefix: string): Promise<number> {
        if (!this.client || !this.isConnected) return 0;
        let deleted = 0;
        let cursor = '0';
        try {
            do {
                const [nextCursor, keys] = await this.client.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 100);
                cursor = nextCursor;
                if (keys.length > 0) {
                    deleted += await this.client.del(...keys);
                }
            } while (cursor !== '0');
            return deleted;
        } catch (error: any) {
            this.logThrottled('error', `[CacheService] Error invalidating prefix ${prefix}:`, error.message);
            return deleted;
        }
    }

    /**
     * Get a value from the cache.
     * Fails safely if Redis is unavailable (returns null).
     */
    async get(key: string): Promise<string | null> {
        if (!this.client || !this.isConnected) {
            logger.warn(`[CacheService] Redis is unavailable. Cannot get key: ${key}`);
            return null;
        }
        try {
            return await this.client.get(key);
        } catch (error: any) {
            logger.error(`[CacheService] Error getting key ${key}:`, error.message);
            return null;
        }
    }

    /**
     * Set a value in the cache with an optional TTL (in seconds).
     * Fails safely if Redis is unavailable.
     */
    async set(key: string, value: string, ttlSeconds?: number): Promise<boolean> {
        if (!this.client || !this.isConnected) {
            logger.warn(`[CacheService] Redis is unavailable. Cannot set key: ${key}`);
            return false;
        }
        try {
            if (ttlSeconds) {
                await this.client.set(key, value, 'EX', ttlSeconds);
            } else {
                await this.client.set(key, value);
            }
            return true;
        } catch (error: any) {
            logger.error(`[CacheService] Error setting key ${key}:`, error.message);
            return false;
        }
    }

    /**
     * Delete a value from the cache.
     * Fails safely if Redis is unavailable.
     */
    async delete(key: string): Promise<boolean> {
        if (!this.client || !this.isConnected) {
            logger.warn(`[CacheService] Redis is unavailable. Cannot delete key: ${key}`);
            return false;
        }
        try {
            await this.client.del(key);
            return true;
        } catch (error: any) {
            logger.error(`[CacheService] Error deleting key ${key}:`, error.message);
            return false;
        }
    }

    /**
     * Check if a key exists in the cache.
     * Fails safely if Redis is unavailable.
     */
    async exists(key: string): Promise<boolean> {
        if (!this.client || !this.isConnected) {
            logger.warn(`[CacheService] Redis is unavailable. Cannot check existence of key: ${key}`);
            return false;
        }
        try {
            const result = await this.client.exists(key);
            return result === 1;
        } catch (error: any) {
            logger.error(`[CacheService] Error checking existence of key ${key}:`, error.message);
            return false;
        }
    }

    /**
     * Atomically verifies an OTP code and manages its attempt counter.
     * @returns 'SUCCESS' | 'INVALID_CODE' | 'TOO_MANY_ATTEMPTS' | 'NOT_FOUND' | 'ERROR'
     */
    async verifyOtp(key: string, code: string, maxAttempts: number): Promise<'SUCCESS' | 'INVALID_CODE' | 'TOO_MANY_ATTEMPTS' | 'NOT_FOUND' | 'ERROR'> {
        if (!this.client || !this.isConnected) {
            logger.warn(`[CacheService] Redis is unavailable. Cannot verify OTP key: ${key}`);
            return 'ERROR';
        }

        const script = `
            local key = KEYS[1]
            local codeArg = ARGV[1]
            local maxAttempts = tonumber(ARGV[2])

            local data = redis.call('GET', key)
            if not data then return "NOT_FOUND" end

            local decoded = cjson.decode(data)
            local storedCode = decoded.code
            local attempts = tonumber(decoded.attempts) or 0

            if storedCode == codeArg then
                redis.call('DEL', key)
                return "SUCCESS"
            else
                attempts = attempts + 1
                if attempts >= maxAttempts then
                    redis.call('DEL', key)
                    return "TOO_MANY_ATTEMPTS"
                else
                    decoded.attempts = attempts
                    local ttl = redis.call('PTTL', key)
                    if ttl > 0 then
                        redis.call('SET', key, cjson.encode(decoded), 'PX', ttl)
                    else
                        redis.call('SET', key, cjson.encode(decoded))
                    end
                    return "INVALID_CODE"
                end
            end
        `;

        try {
            const result = await this.client.eval(script, 1, key, code, maxAttempts);
            return result as 'SUCCESS' | 'INVALID_CODE' | 'TOO_MANY_ATTEMPTS' | 'NOT_FOUND';
        } catch (error: any) {
            logger.error(`[CacheService] Error executing verifyOtp for key ${key}:`, error.message);
            return 'ERROR';
        }
    }

    /**
     * Atomically compares a key's value with an expected value and deletes it if it matches.
     * @returns true if deleted, false if mismatch or not found
     */
    async compareAndDelete(key: string, expectedValue: string): Promise<boolean> {
        if (!this.client || !this.isConnected) {
            logger.warn(`[CacheService] Redis is unavailable. Cannot perform compareAndDelete for key: ${key}`);
            return false;
        }

        const script = `
            if redis.call('GET', KEYS[1]) == ARGV[1] then
                return redis.call('DEL', KEYS[1])
            else
                return 0
            end
        `;

        try {
            const result = await this.client.eval(script, 1, key, expectedValue);
            return result === 1;
        } catch (error: any) {
            logger.error(`[CacheService] Error executing compareAndDelete for key ${key}:`, error.message);
            return false;
        }
    }

    /**
     * Closes the Redis connection.
     */
    async close(): Promise<void> {
        this.isClosed = true;
        if (this.client) {
            if (typeof this.client.removeAllListeners === 'function') {
                this.client.removeAllListeners('close');
                this.client.removeAllListeners('error');
            }
            if (typeof this.client.disconnect === 'function') {
                this.client.disconnect();
            } else if (typeof this.client.quit === 'function') {
                await this.client.quit();
            }
            this.client = null;
            this.isConnected = false;
        }
    }
}

// Export a singleton instance
export const cacheService = new CacheService();
