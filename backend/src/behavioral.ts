export interface BehavioralObservationInput {
    interactionTimeMs?: number;
    mousePathEfficiency?: number;
    mouseVelocityVariance?: number;
    keyFlightTimeVariance?: number;
    keystrokeCount?: number;
    pointerSamples?: number;
    navigationCount?: number;
}

export interface BehavioralAnalysisResult {
    sufficientEvidence: boolean;
    isBot: boolean;
    isAnomalous: boolean;
    riskSeverity: number;
    reasons: string[];
}

const HUMAN_MIN_INTERACTION_TIME_MS = 800;
const BOT_MOUSE_EFFICIENCY_THRESHOLD = 0.985;
const MIN_POINTER_SAMPLES_FOR_EFFICIENCY = 8;
const MIN_KEYSTROKES_FOR_VARIANCE = 6;

export function analyzeBehavior(metrics?: BehavioralObservationInput | null): BehavioralAnalysisResult {
    if (!metrics || typeof metrics !== 'object') {
        return {
            sufficientEvidence: false,
            isBot: false,
            isAnomalous: false,
            riskSeverity: 0,
            reasons: ['No behavioral telemetry supplied'],
        };
    }

    const reasons: string[] = [];
    let severity = 0;
    let signalsEvaluated = 0;

    // 1. Validate numeric ranges (never trust negative/NaN client telemetry)
    const numericFields = [
        metrics.interactionTimeMs,
        metrics.mousePathEfficiency,
        metrics.mouseVelocityVariance,
        metrics.keyFlightTimeVariance,
    ];
    for (const val of numericFields) {
        if (val !== undefined && (typeof val !== 'number' || !Number.isFinite(val) || val < 0)) {
            return {
                sufficientEvidence: true,
                isBot: false,
                isAnomalous: true,
                riskSeverity: 25,
                reasons: ['Malformed or negative client behavioral metric detected'],
            };
        }
    }

    // 2. Super-fast automated form submission (only when interactionTimeMs is explicitly measured)
    if (metrics.interactionTimeMs !== undefined && metrics.interactionTimeMs > 0) {
        signalsEvaluated++;
        if (metrics.interactionTimeMs < HUMAN_MIN_INTERACTION_TIME_MS && (metrics.keystrokeCount || 0) >= 4) {
            severity += 30;
            reasons.push('Super-human interaction speed measured');
        }
    }

    // 3. Mouse path efficiency (requires minimum pointer sample count to avoid single-click false positives)
    if (
        metrics.mousePathEfficiency !== undefined &&
        (metrics.pointerSamples || 0) >= MIN_POINTER_SAMPLES_FOR_EFFICIENCY
    ) {
        signalsEvaluated++;
        if (metrics.mousePathEfficiency > BOT_MOUSE_EFFICIENCY_THRESHOLD) {
            severity += 20;
            reasons.push('Near-linear automated pointer trajectory observed');
        }
    }

    // 4. Keystroke flight-time variance (never capture typed characters; timing variance only)
    if (
        metrics.keyFlightTimeVariance !== undefined &&
        (metrics.keystrokeCount || 0) >= MIN_KEYSTROKES_FOR_VARIANCE
    ) {
        signalsEvaluated++;
        if (metrics.keyFlightTimeVariance < 0.0005) {
            severity += 25;
            reasons.push('Near-zero inter-key timing variance observed');
        }
    }

    if (signalsEvaluated === 0) {
        return {
            sufficientEvidence: false,
            isBot: false,
            isAnomalous: false,
            riskSeverity: 0,
            reasons: ['Insufficient interaction events for behavioral evaluation'],
        };
    }

    // Never revoke from one weak signal alone; cap continuous severity contribution prudently
    const cappedSeverity = Math.min(60, severity);
    return {
        sufficientEvidence: true,
        isBot: cappedSeverity >= 50,
        isAnomalous: cappedSeverity > 0,
        riskSeverity: cappedSeverity,
        reasons,
    };
}
