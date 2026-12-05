/**
 * CI Production Dependency Audit Gate (Checkpoint 6A).
 *
 * Fails closed on:
 *  - Any CRITICAL vulnerability in production dependencies.
 *  - Any HIGH vulnerability in production dependencies outside the explicitly
 *    approved, expiring exception list documented in
 *    docs/security/DEPENDENCY_SECURITY_ASSESSMENT.md.
 */

const { spawnSync } = require('child_process');

const APPROVED_PROD_HIGH_EXCEPTIONS = new Set([
    'prisma',
    '@prisma/config',
    'effect',
    'deepmerge-ts',
]);

function runAudit() {
    const cmd = process.platform === 'win32' ? 'cmd.exe' : 'npm';
    const args = process.platform === 'win32'
        ? ['/c', 'npm', 'audit', '--omit=dev', '--json']
        : ['audit', '--omit=dev', '--json'];
    const res = spawnSync(cmd, args, {
        shell: false,
        encoding: 'utf8',
        maxBuffer: 10 * 1024 * 1024,
    });

    const stdout = (res.stdout || '').trim();
    if (!stdout) {
        console.error('[audit-gate] npm audit produced no JSON output:', res.stderr);
        process.exit(2);
    }

    let report;
    try {
        report = JSON.parse(stdout);
    } catch (err) {
        console.error('[audit-gate] Failed to parse npm audit JSON:', err.message);
        process.exit(2);
    }

    if (report.error) {
        console.error('[audit-gate] npm audit endpoint error:', report.error);
        process.exit(2);
    }

    const vulns = report.vulnerabilities || {};
    const blocking = [];
    const exempted = [];

    for (const [pkg, info] of Object.entries(vulns)) {
        const sev = info && info.severity;
        if (sev === 'critical') {
            blocking.push({ pkg, severity: sev, reason: 'CRITICAL vulnerabilities are strictly prohibited' });
        } else if (sev === 'high') {
            if (APPROVED_PROD_HIGH_EXCEPTIONS.has(pkg)) {
                exempted.push({ pkg, severity: sev });
            } else {
                blocking.push({ pkg, severity: sev, reason: 'Unapproved HIGH vulnerability in production dependencies' });
            }
        }
    }

    const meta = report.metadata && report.metadata.vulnerabilities ? report.metadata.vulnerabilities : {};
    console.log('[audit-gate] Production vulnerability summary:', JSON.stringify(meta));
    if (exempted.length > 0) {
        console.log('[audit-gate] Approved expiring exceptions:', exempted.map((e) => `${e.pkg} (${e.severity})`).join(', '));
    }

    if (blocking.length > 0) {
        console.error('[audit-gate] FAILED — Blocking production vulnerabilities found:');
        for (const item of blocking) {
            console.error(`  - ${item.pkg} [${item.severity}]: ${item.reason}`);
        }
        process.exit(1);
    }

    console.log('[audit-gate] PASSED — Zero critical and zero unapproved high production vulnerabilities.');
}

runAudit();
