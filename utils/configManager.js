const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { captureException } = require('./sentry');

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

let cachedConfig = null;
let loadPromise = null;
let writeQueue = Promise.resolve();

function getConfigPath() {
	return process.env.GUILD_SETTINGS_PATH
		? path.resolve(process.env.GUILD_SETTINGS_PATH)
		: path.resolve(__dirname, '../guild_settings.json');
}

function safeJsonReviver(key, value) {
	if (FORBIDDEN_KEYS.has(key)) {
		return undefined;
	}
	return value;
}

function cloneSafe(obj) {
	return JSON.parse(JSON.stringify(obj), safeJsonReviver);
}

/**
 * Loads configuration directly from disk.
 * Returns {} only if file does not exist (ENOENT initial state).
 * Throws hard error on JSON syntax corruption or I/O access errors.
 */
async function loadConfigFromDisk() {
	const configPath = getConfigPath();
	if (!existsSync(configPath)) {
		return {};
	}
	const data = await fs.readFile(configPath, 'utf8');
	const parsed = JSON.parse(data, safeJsonReviver);
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error('guild_settings.json must contain a JSON object.');
	}
	return parsed;
}

/**
 * Ensures cachedConfig is populated once without racing concurrent updateConfig() calls.
 */
async function ensureConfigLoaded() {
	if (cachedConfig !== null) return cachedConfig;

	if (!loadPromise) {
		loadPromise = loadConfigFromDisk()
			.then((diskConfig) => {
				if (cachedConfig === null) {
					cachedConfig = diskConfig;
				}
				return cachedConfig;
			})
			.finally(() => {
				loadPromise = null;
			});
	}

	return loadPromise;
}

/**
 * Returns a deep-cloned snapshot of current configuration.
 */
async function getConfig() {
	if (cachedConfig === null) {
		try {
			await ensureConfigLoaded();
		}
		catch (error) {
			captureException(error);
			console.error('Critical: Failed to read guild_settings.json:', error);
			throw new Error('Failed to load guild configuration store: ' + error.message);
		}
	}
	return cloneSafe(cachedConfig);
}

/**
 * Atomically updates guild configuration through serialized mutator functions.
 * Serializes writes using an unpoisonable promise mutex queue, modifies a draft clone
 * to prevent dirty in-memory cache desynchronization, and writes atomically via rename.
 * @param {function(Object): (void|Promise<void>)} mutatorFn
 */
async function updateConfig(mutatorFn) {
	const currentTask = (async () => {
		await writeQueue.catch(() => {
			// Absorb previous queue rejection so mutex is never poisoned
		});

		if (cachedConfig === null) {
			await ensureConfigLoaded();
		}

		const draft = cloneSafe(cachedConfig);
		await mutatorFn(draft);

		const configPath = getConfigPath();
		await fs.mkdir(path.dirname(configPath), { recursive: true });
		const tempFile = `${configPath}.tmp.${Date.now()}.${Math.random().toString(36).substring(2)}`;
		const sanitizedDraft = cloneSafe(draft);
		const payload = JSON.stringify(sanitizedDraft, null, 4);

		try {
			await fs.writeFile(tempFile, payload, 'utf8');
			await fs.rename(tempFile, configPath);
			cachedConfig = sanitizedDraft;
		}
		catch (writeErr) {
			try {
				await fs.unlink(tempFile);
			}
			catch {
				// Ignore temp file unlink failure
			}
			captureException(writeErr);
			console.error('Critical: Error persisting atomic configuration:', writeErr);
			throw writeErr;
		}
	})();

	writeQueue = currentTask;
	return currentTask;
}

/**
 * Legacy compatibility wrapper for saveConfig with atomic guarantee.
 */
async function saveConfig(config) {
	const snapshot = cloneSafe(config || {});
	return updateConfig((draft) => {
		Object.keys(draft).forEach((key) => delete draft[key]);
		for (const key of Object.keys(snapshot)) {
			if (!FORBIDDEN_KEYS.has(key)) {
				draft[key] = snapshot[key];
			}
		}
	});
}

/**
 * Gets the settings for a specific guild.
 * @param {string} guildId
 * @returns {Promise<Object>} The guild's settings.
 */
async function getGuildSettings(guildId) {
	const config = await getConfig();
	if (!config[guildId]) {
		config[guildId] = { settings: {} };
	}
	return config[guildId].settings;
}

/**
 * Waits for all queued config writes to complete (used during graceful shutdown).
 */
async function flushWrites() {
	await writeQueue.catch(() => {
		// Ignore write failure during shutdown flush
	});
}

/**
 * Resets in-memory cache (intended exclusively for automated tests).
 */
function _resetCacheForTesting() {
	cachedConfig = null;
	loadPromise = null;
	writeQueue = Promise.resolve();
}

module.exports = {
	getConfig,
	getConfigPath,
	updateConfig,
	saveConfig,
	getGuildSettings,
	flushWrites,
	_resetCacheForTesting,
};
