const { captureException } = require('./sentry');

const attachedConnections = new WeakSet();

/**
 * Idempotently attaches a safe 'error' listener to a standalone VoiceConnection
 * so emitted errors never crash the process as unhandled EventEmitter exceptions.
 */
function attachSafeVoiceListeners(connection, guildId) {
	if (!connection || typeof connection.on !== 'function') return connection;
	if (attachedConnections.has(connection)) return connection;

	attachedConnections.add(connection);
	connection.on('error', (error) => {
		captureException(error);
		console.error(`[VoiceConnection ${guildId}] Error:`, error?.message || error);
	});

	return connection;
}

module.exports = { attachSafeVoiceListeners };
