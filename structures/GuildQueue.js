const {
	createAudioPlayer,
	createAudioResource,
	AudioPlayerStatus,
	VoiceConnectionStatus,
	VoiceConnectionDisconnectReason,
	entersState,
	joinVoiceChannel,
	getVoiceConnection,
} = require('@discordjs/voice');
const { captureException } = require('../utils/sentry');
const { findAudioFileAsync } = require('../utils/fileSearch');
const { getConfig } = require('../utils/configManager');
const { detachSafeVoiceListeners } = require('../utils/voice');

class GuildQueue {
	constructor(guild, textChannel, voiceChannel) {
		this.guild = guild;
		this.textChannel = textChannel;
		this.voiceChannel = voiceChannel;
		this.songs = [];
		this.index = 0;
		this.isSingleTrack = false;
		this.isDestroyed = false;
		this.consecutiveErrors = 0;
		this.hasPlayedCurrentTrack = false;
		this.idleTimer = null;
		this.emptyChannelTimer = null;
		this.reconnectTimer = null;
		this.reconnectTimerResolve = null;
		this.isReconnecting = false;
		this.pendingPlayOnReady = false;
		this.readyTimeoutMs = 15000;
		this.reconnectInitialWaitMs = 5000;
		this.reconnectBaseDelayMs = 2000;
		this.reconnectMaxDelayMs = 30000;
		this.reconnectReadyTimeoutMs = 10000;
		this.maxReconnectAttempts = 8;
		this.lastConnErrorMessage = null;
		this.lastConnErrorTime = 0;
		this.suppressedConnErrors = 0;
		this.errorThrottleWindowMs = 10000;

		this.player = createAudioPlayer();

		const existingConnection = getVoiceConnection(guild.id);
		if (
			existingConnection &&
			existingConnection.joinConfig.channelId === voiceChannel.id &&
			existingConnection.state.status !== VoiceConnectionStatus.Destroyed
		) {
			this.connection = existingConnection;
		}
		else {
			this.connection = joinVoiceChannel({
				channelId: voiceChannel.id,
				guildId: guild.id,
				adapterCreator: guild.voiceAdapterCreator,
			});
		}

		this.subscription = this.connection.subscribe(this.player);

		this._onPlayerIdle = (oldState) => {
			this.handleIdle(oldState).catch((err) => {
				captureException(err);
				console.error(`[GuildQueue ${this.guild.id}] Unhandled error in handleIdle:`, err);
			});
		};
		this._onPlayerPlaying = () => {
			this.hasPlayedCurrentTrack = true;
			this.consecutiveErrors = 0;
			this.clearIdleTimer();
		};
		this._onPlayerError = (error) => {
			captureException(error);
			console.error(`[GuildQueue ${this.guild.id}] AudioPlayer Error:`, error.message);
			this.consecutiveErrors++;
			if (this.consecutiveErrors >= 3) {
				console.error(`[GuildQueue ${this.guild.id}] Consecutive audio player errors threshold (3) reached. Halting playback.`);
				this.player.stop(true);
				this.startIdleTimer();
			}
			// Note: Do NOT manually advance queue here; @discordjs/voice emits Idle after error.
		};
		this._onConnError = (error) => {
			const message = error?.message || String(error);
			const now = Date.now();
			if (
				message === this.lastConnErrorMessage &&
				now - this.lastConnErrorTime < this.errorThrottleWindowMs
			) {
				this.suppressedConnErrors++;
				return;
			}
			if (this.suppressedConnErrors > 0) {
				console.error(
					`[GuildQueue ${this.guild.id}] Suppressed ${this.suppressedConnErrors} repeated VoiceConnection errors (${this.lastConnErrorMessage}).`,
				);
				this.suppressedConnErrors = 0;
			}
			this.lastConnErrorMessage = message;
			this.lastConnErrorTime = now;
			captureException(error);
			console.error(`[GuildQueue ${this.guild.id}] VoiceConnection Error:`, message);
		};
		this._onConnReady = () => {
			if (this.suppressedConnErrors > 0) {
				console.error(
					`[GuildQueue ${this.guild.id}] Suppressed ${this.suppressedConnErrors} repeated VoiceConnection errors (${this.lastConnErrorMessage}).`,
				);
				this.suppressedConnErrors = 0;
				this.lastConnErrorMessage = null;
			}
			if (
				this.pendingPlayOnReady &&
				!this.isDestroyed &&
				this.songs.length > 0 &&
				this.consecutiveErrors < 3 &&
				this.player.state?.status === AudioPlayerStatus.Idle
			) {
				this.pendingPlayOnReady = false;
				this.play().catch((err) => {
					captureException(err);
					console.error(`[GuildQueue ${this.guild.id}] Unhandled error resuming playback on Ready:`, err);
				});
			}
		};
		this._onConnDisconnected = (oldState, newState) => {
			this.handleDisconnect(oldState, newState).catch((err) => {
				captureException(err);
				console.error(`[GuildQueue ${this.guild.id}] Unhandled error in handleDisconnect:`, err);
			});
		};

		detachSafeVoiceListeners(this.connection);
		this.setupListeners();

		if (guild?.client) {
			if (guild.client.musicQueues) guild.client.musicQueues.set(guild.id, this);
			if (guild.client.musicQueue) guild.client.musicQueue.set(guild.id, this);
		}
	}

	setupListeners() {
		this.player.on(AudioPlayerStatus.Idle, this._onPlayerIdle);
		this.player.on(AudioPlayerStatus.Playing, this._onPlayerPlaying);
		this.player.on('error', this._onPlayerError);

		this.connection.on('error', this._onConnError);
		this.connection.on(VoiceConnectionStatus.Ready, this._onConnReady);
		this.connection.on(VoiceConnectionStatus.Disconnected, this._onConnDisconnected);
	}

	sleepReconnect(ms) {
		return new Promise((resolve) => {
			this.reconnectTimerResolve = resolve;
			this.reconnectTimer = setTimeout(() => {
				this.reconnectTimer = null;
				this.reconnectTimerResolve = null;
				resolve();
			}, ms);
		});
	}

	clearReconnectTimer() {
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		if (this.reconnectTimerResolve) {
			const resolve = this.reconnectTimerResolve;
			this.reconnectTimerResolve = null;
			resolve();
		}
	}

	wakeReconnect() {
		this.clearReconnectTimer();
	}

	async handleDisconnect(oldState, newState) {
		if (this.isDestroyed) return;

		// Manual disconnect should tear down cleanly rather than attempt rejoin
		if (newState.reason === VoiceConnectionDisconnectReason.Manual) {
			this.destroy();
			return;
		}

		// Close code 4014: channel deleted, kicked, or moved between channels
		if (
			newState.reason === VoiceConnectionDisconnectReason.WebSocketClose &&
			newState.closeCode === 4014
		) {
			try {
				await Promise.race([
					entersState(this.connection, VoiceConnectionStatus.Signalling, this.reconnectInitialWaitMs),
					entersState(this.connection, VoiceConnectionStatus.Connecting, this.reconnectInitialWaitMs),
					entersState(this.connection, VoiceConnectionStatus.Ready, this.reconnectInitialWaitMs),
				]);
			}
			catch {
				this.destroy();
			}
			return;
		}

		if (this.isReconnecting) return;
		this.isReconnecting = true;

		if (this.connection.state?.status === VoiceConnectionStatus.Ready) {
			this.isReconnecting = false;
			return;
		}

		try {
			await Promise.race([
				entersState(this.connection, VoiceConnectionStatus.Signalling, this.reconnectInitialWaitMs),
				entersState(this.connection, VoiceConnectionStatus.Connecting, this.reconnectInitialWaitMs),
				entersState(this.connection, VoiceConnectionStatus.Ready, this.reconnectInitialWaitMs),
			]);
			this.isReconnecting = false;
		}
		catch {
			let autoVCEnabled = false;
			try {
				const config = await getConfig();
				autoVCEnabled = Boolean(config[this.guild.id]?.settings?.autoVC);
			}
			catch {
				// Ignore config read errors during reconnect loop
			}

			for (let attempt = 1; autoVCEnabled || attempt <= this.maxReconnectAttempts; attempt++) {
				if (this.isDestroyed) {
					this.isReconnecting = false;
					return;
				}
				if (this.connection.state?.status === VoiceConnectionStatus.Ready) {
					this.isReconnecting = false;
					return;
				}
				if (this.connection.state?.status === VoiceConnectionStatus.Destroyed) {
					console.warn(`[GuildQueue ${this.guild.id}] VoiceConnection is Destroyed. Aborting reconnect.`);
					break;
				}

				const backoffMs = Math.min(
					this.reconnectMaxDelayMs,
					this.reconnectBaseDelayMs * (2 ** Math.min(attempt - 1, 10)),
				);

				console.log(
					`[GuildQueue ${this.guild.id}] Voice reconnect attempt ${attempt}/${autoVCEnabled ? '∞' : this.maxReconnectAttempts}...`,
				);
				const rejoined = this.connection.rejoin();
				if (!rejoined) {
					if (this.connection.state?.status === VoiceConnectionStatus.Destroyed) {
						console.warn(
							`[GuildQueue ${this.guild.id}] connection.rejoin() returned false because VoiceConnection is Destroyed. Aborting reconnect.`,
						);
						break;
					}
					console.warn(
						`[GuildQueue ${this.guild.id}] connection.rejoin() returned false (adapter unavailable; waiting for gateway recovery). Retrying in ${backoffMs}ms...`,
					);
					if ((autoVCEnabled || attempt < this.maxReconnectAttempts) && !this.isDestroyed) {
						await this.sleepReconnect(backoffMs);
					}
					continue;
				}

				try {
					await entersState(this.connection, VoiceConnectionStatus.Ready, this.reconnectReadyTimeoutMs);
					this.isReconnecting = false;
					console.log(`[GuildQueue ${this.guild.id}] Voice connection recovered on attempt ${attempt}.`);
					if (
						this.pendingPlayOnReady &&
						!this.isDestroyed &&
						this.songs.length > 0 &&
						this.consecutiveErrors < 3 &&
						this.player.state?.status === AudioPlayerStatus.Idle
					) {
						this.pendingPlayOnReady = false;
						this.play().catch((err) => {
							captureException(err);
							console.error(`[GuildQueue ${this.guild.id}] Unhandled error resuming playback after reconnect:`, err);
						});
					}
					return;
				}
				catch {
					if ((autoVCEnabled || attempt < this.maxReconnectAttempts) && !this.isDestroyed) {
						await this.sleepReconnect(backoffMs);
					}
				}
			}
			this.isReconnecting = false;
			console.warn(`[GuildQueue ${this.guild.id}] Voice reconnection failed. Destroying queue.`);
			this.destroy();
		}
	}

	setPlaylist(songs, shuffle = false, isSingleTrack = false) {
		this.songs = [...songs];
		this.isSingleTrack = isSingleTrack;
		if (shuffle) {
			this.shuffleAll();
		}
		this.index = 0;
	}

	shuffleAll() {
		for (let i = this.songs.length - 1; i > 0; i--) {
			const j = Math.floor(Math.random() * (i + 1));
			[this.songs[i], this.songs[j]] = [this.songs[j], this.songs[i]];
		}
	}

	shuffle() {
		if (this.songs.length <= 1) return;
		if (this.index < 0 || this.index >= this.songs.length) {
			this.shuffleAll();
			this.index = 0;
			return;
		}
		const currentSong = this.songs[this.index];
		const remaining = this.songs.filter((_, idx) => idx !== this.index);
		for (let i = remaining.length - 1; i > 0; i--) {
			const j = Math.floor(Math.random() * (i + 1));
			[remaining[i], remaining[j]] = [remaining[j], remaining[i]];
		}
		this.songs = [currentSong, ...remaining];
		this.index = 0;
	}

	async play() {
		if (this.isDestroyed || this.songs.length === 0) return false;

		let attempts = 0;
		const maxAttempts = this.songs.length;

		while (attempts < maxAttempts) {
			if (this.isDestroyed) return false;

			if (this.index >= this.songs.length) {
				this.index = 0;
				try {
					const config = await getConfig();
					if (this.isDestroyed) return false;
					if (config[this.guild.id]?.settings?.shuffle) {
						this.shuffleAll();
					}
				}
				catch {
					// Ignore config read errors during in-flight playback loop
				}
			}

			const song = this.songs[this.index];
			const filePath = await findAudioFileAsync(song);
			if (this.isDestroyed) return false;

			if (filePath) {
				if (this.connection && this.connection.state?.status !== VoiceConnectionStatus.Ready) {
					try {
						await entersState(this.connection, VoiceConnectionStatus.Ready, this.readyTimeoutMs);
					}
					catch (readyErr) {
						if (this.isDestroyed) return false;
						if (this.connection.state?.status !== VoiceConnectionStatus.Destroyed) {
							this.pendingPlayOnReady = true;
						}
						captureException(readyErr);
						console.error(`[GuildQueue ${this.guild.id}] Voice connection did not become Ready within ${this.readyTimeoutMs}ms:`, readyErr.message);
						return false;
					}
				}
				if (this.isDestroyed) return false;

				try {
					this.pendingPlayOnReady = false;
					this.hasPlayedCurrentTrack = false;
					const resource = createAudioResource(filePath);
					this.player.play(resource);
					return true;
				}
				catch (err) {
					captureException(err);
					console.error(`[GuildQueue ${this.guild.id}] Failed to create audio resource for ${song}:`, err);
				}
			}

			console.warn(`[GuildQueue ${this.guild.id}] Skipping unplayable song: ${song}`);
			this.index++;
			attempts++;
		}

		console.error(`[GuildQueue ${this.guild.id}] No playable tracks found in playlist.`);
		this.startIdleTimer();
		return false;
	}

	async handleIdle(oldState) {
		if (this.isDestroyed || this.consecutiveErrors >= 3) return;

		if (this.songs.length === 0) {
			this.startIdleTimer();
			return;
		}

		// Guard against corrupt/0-byte files transitioning Buffering -> Idle without emitting 'error'
		if (!this.hasPlayedCurrentTrack && oldState && oldState.status !== AudioPlayerStatus.Playing) {
			this.consecutiveErrors++;
			if (this.consecutiveErrors >= 3) {
				console.error(`[GuildQueue ${this.guild.id}] Consecutive immediate idle failures (3) reached. Halting playback.`);
				this.startIdleTimer();
				return;
			}
		}

		if (this.isSingleTrack) {
			try {
				const config = await getConfig();
				if (this.isDestroyed) return;
				if (config[this.guild.id]?.settings?.repeat && this.consecutiveErrors < 3) {
					if (this.isReconnecting || this.connection?.state?.status === VoiceConnectionStatus.Disconnected) {
						this.pendingPlayOnReady = true;
						return;
					}
					await this.play();
					return;
				}
			}
			catch (err) {
				console.error(`[GuildQueue ${this.guild.id}] Error reading config in handleIdle:`, err);
			}
			if (!this.isDestroyed) {
				this.startIdleTimer();
			}
			return;
		}

		this.index++;
		if (this.index >= this.songs.length) {
			let config = {};
			try {
				config = await getConfig();
				if (this.isDestroyed) return;
			}
			catch {
				// Ignore config read error during idle advancement
			}

			if (config[this.guild.id]?.settings?.repeat === false) {
				this.startIdleTimer();
				return;
			}

			this.index = 0;
			if (config[this.guild.id]?.settings?.shuffle) {
				this.shuffleAll();
			}
		}

		if (this.isReconnecting || this.connection?.state?.status === VoiceConnectionStatus.Disconnected) {
			this.pendingPlayOnReady = true;
			return;
		}

		await this.play();
	}

	startIdleTimer(timeoutMs = 5 * 60 * 1000) {
		if (this.isDestroyed) return;
		this.clearIdleTimer();
		this.idleTimer = setTimeout(() => {
			console.log(`[GuildQueue ${this.guild.id}] Inactivity timeout reached. Destroying queue.`);
			this.destroy();
		}, timeoutMs);
	}

	clearIdleTimer() {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
		}
	}

	startEmptyChannelTimer(timeoutMs = 5 * 60 * 1000) {
		if (this.isDestroyed || this.emptyChannelTimer) return;
		this.emptyChannelTimer = setTimeout(() => {
			this.emptyChannelTimer = null;
			console.log(`[GuildQueue ${this.guild.id}] Voice channel empty timeout reached. Destroying queue.`);
			this.destroy();
		}, timeoutMs);
	}

	clearEmptyChannelTimer() {
		if (this.emptyChannelTimer) {
			clearTimeout(this.emptyChannelTimer);
			this.emptyChannelTimer = null;
		}
	}

	stop() {
		this.destroy();
	}

	destroy({ destroyConnection = true } = {}) {
		if (this.isDestroyed) return;
		this.isDestroyed = true;
		this.clearIdleTimer();
		this.clearEmptyChannelTimer();
		this.clearReconnectTimer();

		if (this.subscription && typeof this.subscription.unsubscribe === 'function') {
			try {
				this.subscription.unsubscribe();
			}
			catch {
				// Ignore subscription cleanup errors
			}
			this.subscription = null;
		}

		if (this.player) {
			try {
				this.player.stop(true);
			}
			catch {
				// Ignore stop errors during teardown
			}
			this.player.off(AudioPlayerStatus.Idle, this._onPlayerIdle);
			this.player.off(AudioPlayerStatus.Playing, this._onPlayerPlaying);
			this.player.off('error', this._onPlayerError);
		}

		if (this.connection) {
			if (destroyConnection && this.connection.state?.status !== VoiceConnectionStatus.Destroyed) {
				try {
					this.connection.destroy();
				}
				catch {
					// Ignore voice connection destroy error
				}
			}
			this.connection.off('error', this._onConnError);
			this.connection.off(VoiceConnectionStatus.Ready, this._onConnReady);
			this.connection.off(VoiceConnectionStatus.Disconnected, this._onConnDisconnected);
		}

		if (this.guild?.client?.musicQueues?.get(this.guild.id) === this) {
			this.guild.client.musicQueues.delete(this.guild.id);
		}
		if (this.guild?.client?.musicQueue?.get(this.guild.id) === this) {
			this.guild.client.musicQueue.delete(this.guild.id);
		}
	}
}

module.exports = { GuildQueue };
