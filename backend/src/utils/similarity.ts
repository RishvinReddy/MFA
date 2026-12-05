export function cosineSimilarity(a: number[], b: number[]) {
    if (a.length !== b.length) {
        throw new Error("Vectors must have same dimensionality");
    }

    const dot = a.reduce((sum, val, i) => sum + val * b[i], 0);
    const magA = Math.sqrt(a.reduce((sum, val) => sum + val * val, 0));
    const magB = Math.sqrt(b.reduce((sum, val) => sum + val * val, 0));

    if (magA === 0 || magB === 0) return 0;

    return dot / (magA * magB);
}

const TOKEN_CANONICAL_MAP: Record<string, string> = {
    '0': 'zero',
    '1': 'one',
    '2': 'two',
    to: 'two',
    too: 'two',
    '3': 'three',
    '4': 'four',
    for: 'four',
    '5': 'five',
    '6': 'six',
    '7': 'seven',
    '8': 'eight',
    ate: 'eight',
    '9': 'nine',
    harbour: 'harbor',
};

function canonicalizeWord(word: string): string {
    return TOKEN_CANONICAL_MAP[word] || word;
}

function charLevenshtein(a: string, b: string): number {
    if (a === b) return 0;
    const m = a.length;
    const n = b.length;
    if (m === 0) return n;
    if (n === 0) return m;

    const prev = new Array<number>(n + 1);
    const curr = new Array<number>(n + 1);
    for (let j = 0; j <= n; j++) prev[j] = j;

    for (let i = 1; i <= m; i++) {
        curr[0] = i;
        for (let j = 1; j <= n; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
        }
        for (let j = 0; j <= n; j++) prev[j] = curr[j];
    }
    return prev[n];
}

function wordsEqualFuzzy(targetWord: string, transcriptWord: string): boolean {
    const a = canonicalizeWord(targetWord);
    const b = canonicalizeWord(transcriptWord);
    if (a === b) return true;
    const maxLen = Math.max(a.length, b.length);
    if (maxLen < 4) return false;
    const maxCharEdits = maxLen >= 7 ? 2 : 1;
    return charLevenshtein(a, b) <= maxCharEdits;
}

/**
 * Normalizes and compares a spoken transcript to an expected challenge phrase.
 * Uses semi-global word-level bounded Levenshtein distance with Whisper digit/homophone
 * canonicalization, bounded per-word typo tolerance, and split compound handling.
 * Allowed word errors: max(1, floor(targetWords.length / 3)) for multi-word targets,
 * requiring at least one matched word.
 */
export function fuzzyPhraseMatch(target: string, transcript: string): boolean {
    if (!transcript || !target) return false;

    const normalize = (s: string) =>
        s
            .toLowerCase()
            .replace(/[^\w\s]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();

    const targetWords = normalize(target)
        .split(' ')
        .filter((w) => w.length > 0)
        .map(canonicalizeWord);
    const transWords = normalize(transcript)
        .split(' ')
        .filter((w) => w.length > 0)
        .map(canonicalizeWord);

    const m = targetWords.length;
    const n = transWords.length;
    if (m === 0 || n === 0) return false;

    const allowedErrors = m === 1 ? 0 : Math.max(1, Math.floor(m / 3));

    // Semi-global DP: dp[i][j] = minimum word edits aligning targetWords[0..i-1] ending at transWords[0..j-1]
    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(Infinity));
    for (let j = 0; j <= n; j++) {
        dp[0][j] = 0; // Free leading conversational filler
    }
    for (let i = 1; i <= m; i++) {
        dp[i][0] = i;
    }

    for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++) {
            const subCost = wordsEqualFuzzy(targetWords[i - 1], transWords[j - 1]) ? 0 : 1;
            let best = Math.min(
                dp[i - 1][j] + 1,          // Deletion of target word
                dp[i][j - 1] + 1,          // Insertion of extra word inside phrase
                dp[i - 1][j - 1] + subCost // Match or substitution
            );

            // Allow two split transcript words (e.g. "bio" + "shield") to match compound target word ("bioshield")
            if (j >= 2 && wordsEqualFuzzy(targetWords[i - 1], `${transWords[j - 2]}${transWords[j - 1]}`)) {
                best = Math.min(best, dp[i - 1][j - 2]);
            }

            // Allow compound transcript word ("open" or "bioshield") vs split target words if needed
            if (i >= 2 && wordsEqualFuzzy(`${targetWords[i - 2]}${targetWords[i - 1]}`, transWords[j - 1])) {
                best = Math.min(best, dp[i - 2][j - 1]);
            }

            dp[i][j] = best;
        }
    }

    let minErrors = Infinity;
    for (let j = 1; j <= n; j++) {
        if (dp[m][j] < minErrors) {
            minErrors = dp[m][j];
        }
    }

    return minErrors <= allowedErrors && minErrors < m;
}
