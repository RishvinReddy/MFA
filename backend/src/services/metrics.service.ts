export interface OperationalMetricsSnapshot {
    uptimeSeconds: number;
    httpRequestsTotal: number;
    httpClientErrorsTotal: number;
    httpServerErrorsTotal: number;
    authSuccessTotal: number;
    authFailureTotal: number;
    biometricErrorsTotal: number;
    rateLimitFallbackHits: number;
    avgResponseLatencyMs: number;
}

class MetricsService {
    private readonly startedAt = Date.now();
    private httpRequestsTotal = 0;
    private httpClientErrorsTotal = 0;
    private httpServerErrorsTotal = 0;
    private authSuccessTotal = 0;
    private authFailureTotal = 0;
    private biometricErrorsTotal = 0;
    private rateLimitFallbackHits = 0;
    private latencySumMs = 0;

    recordHttpRequest(statusCode: number, durationMs: number): void {
        this.httpRequestsTotal += 1;
        this.latencySumMs += Math.max(0, durationMs);
        if (statusCode >= 500) {
            this.httpServerErrorsTotal += 1;
        } else if (statusCode >= 400) {
            this.httpClientErrorsTotal += 1;
        }
    }

    recordAuthOutcome(success: boolean): void {
        if (success) this.authSuccessTotal += 1;
        else this.authFailureTotal += 1;
    }

    recordBiometricError(): void {
        this.biometricErrorsTotal += 1;
    }

    recordRateLimitFallback(): void {
        this.rateLimitFallbackHits += 1;
    }

    getSnapshot(): OperationalMetricsSnapshot {
        return {
            uptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1000),
            httpRequestsTotal: this.httpRequestsTotal,
            httpClientErrorsTotal: this.httpClientErrorsTotal,
            httpServerErrorsTotal: this.httpServerErrorsTotal,
            authSuccessTotal: this.authSuccessTotal,
            authFailureTotal: this.authFailureTotal,
            biometricErrorsTotal: this.biometricErrorsTotal,
            rateLimitFallbackHits: this.rateLimitFallbackHits,
            avgResponseLatencyMs:
                this.httpRequestsTotal > 0 ? Number((this.latencySumMs / this.httpRequestsTotal).toFixed(2)) : 0,
        };
    }
}

export const metricsService = new MetricsService();
