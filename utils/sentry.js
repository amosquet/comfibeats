let Sentry = null;
try {
	Sentry = require('@sentry/bun');
}
catch {
	// Sentry SDK unavailable in this runtime (e.g. non-Bun environment)
	Sentry = null;
}

function isSentryEnabled() {
	return Boolean(process.env.SENTRY_DSN && Sentry);
}

function parseSampleRate(raw) {
	if (raw === undefined || raw === null || raw === '') return 0.1;
	const parsed = parseFloat(raw);
	if (!Number.isFinite(parsed)) return 0.1;
	return Math.min(1, Math.max(0, parsed));
}

function initSentry() {
	if (!isSentryEnabled() || typeof Sentry.init !== 'function') return false;
	Sentry.init({
		dsn: process.env.SENTRY_DSN,
		tracesSampleRate: parseSampleRate(process.env.SENTRY_TRACES_SAMPLE_RATE),
	});
	return true;
}

function captureException(err) {
	if (isSentryEnabled() && typeof Sentry.captureException === 'function') {
		Sentry.captureException(err);
	}
}

function captureMessage(message, options) {
	if (isSentryEnabled() && typeof Sentry.captureMessage === 'function') {
		Sentry.captureMessage(message, options);
	}
}

async function closeSentry(timeoutMs = 2000) {
	if (isSentryEnabled() && typeof Sentry.close === 'function') {
		try {
			await Sentry.close(timeoutMs);
		}
		catch {
			// Ignore Sentry close errors during shutdown
		}
	}
}

module.exports = {
	isSentryEnabled,
	parseSampleRate,
	initSentry,
	captureException,
	captureMessage,
	closeSentry,
};
