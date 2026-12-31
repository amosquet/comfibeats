const { captureException } = require('./sentry');

const attachedErrorListeners = new WeakMap();

/**
 * Idempotently attaches a safe 'error' listener to a standalone VoiceConnection
 * so emitted errors never crash the process as unhandled EventEmitter exceptions.
 */
function attachSafeVoiceListeners(connection, guildId) {
	if (!connection || typeof connection.on !== 'function') return connection;
	if (attachedErrorListeners.has(connection)) return connection;

	const listener = (error) => {
		captureException(error);
		console.error(`[VoiceConnection ${guildId}] Error:`, error?.message || error);
	};

	attachedErrorListeners.set(connection, listener);
	connection.on('error', listener);

	return connection;
}

/**
 * Detaches a previously attached safe 'error' listener from a VoiceConnection
 * when a GuildQueue takes ownership of the connection.
 */
function detachSafeVoiceListeners(connection) {
	if (!connection || typeof connection.off !== 'function') return;
	const listener = attachedErrorListeners.get(connection);
	if (!listener) return;

	connection.off('error', listener);
	attachedErrorListeners.delete(connection);
}

module.exports = { attachSafeVoiceListeners, detachSafeVoiceListeners };
