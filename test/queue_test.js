const { describe, test, expect, beforeEach, afterEach, beforeAll, afterAll } = require('bun:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AudioPlayerStatus, VoiceConnectionStatus, VoiceConnectionDisconnectReason } = require('@discordjs/voice');
const { GuildQueue } = require('../structures/GuildQueue');
const { saveConfig, _resetCacheForTesting } = require('../utils/configManager');
const { attachSafeVoiceListeners } = require('../utils/voice');

describe('Voice Lifecycle & State Machine Verification: GuildQueue', () => {
	let tempDir;
	let originalEnvPath;
	let mockGuild;
	let mockVoiceChannel;
	let mockTextChannel;
	let queue;

	beforeAll(() => {
		originalEnvPath = process.env.GUILD_SETTINGS_PATH;
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'comfibeats-queue-test-'));
		process.env.GUILD_SETTINGS_PATH = path.join(tempDir, 'guild_settings.json');
		_resetCacheForTesting();
	});

	afterAll(() => {
		if (originalEnvPath === undefined) {
			delete process.env.GUILD_SETTINGS_PATH;
		}
		else {
			process.env.GUILD_SETTINGS_PATH = originalEnvPath;
		}
		_resetCacheForTesting();
		if (tempDir && fs.existsSync(tempDir)) {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	beforeEach(async () => {
		_resetCacheForTesting();
		await saveConfig({});

		const sharedMap = new Map();
		mockGuild = {
			id: `guild_test_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
			name: 'Test Audio Guild',
			voiceAdapterCreator: () => ({
				sendPayload: () => true,
				destroy: () => {
					// Mock destroy
				},
			}),
			client: {
				musicQueues: sharedMap,
				musicQueue: sharedMap,
			},
		};

		mockVoiceChannel = {
			id: `vc_${Date.now()}`,
			name: 'Lofi Lounge',
		};

		mockTextChannel = {
			id: `tc_${Date.now()}`,
			name: 'bot-commands',
		};

		queue = new GuildQueue(mockGuild, mockTextChannel, mockVoiceChannel);
	});

	afterEach(() => {
		if (queue && !queue.isDestroyed) {
			queue.destroy();
		}
	});

	describe('Initialization & Registration', () => {
		test('registers newly created queue into client.musicQueues and client.musicQueue', () => {
			expect(mockGuild.client.musicQueues.get(mockGuild.id)).toBe(queue);
			expect(mockGuild.client.musicQueue.get(mockGuild.id)).toBe(queue);
			expect(queue.isDestroyed).toBe(false);
			expect(queue.consecutiveErrors).toBe(0);
			expect(queue.index).toBe(0);
		});
	});

	describe('Playlist Configuration & Shuffling', () => {
		test('setPlaylist initializes track list, resets index, and preserves single track flag', () => {
			const songList = ['track_a.mp3', 'track_b.mp3', 'track_c.mp3'];
			queue.setPlaylist(songList, false, true);

			expect(queue.songs).toEqual(songList);
			expect(queue.isSingleTrack).toBe(true);
			expect(queue.index).toBe(0);
		});

		test('shuffleAll shuffles the entire playlist array', () => {
			const songs = Array.from({ length: 50 }, (_, i) => `track_${i}.mp3`);
			queue.setPlaylist(songs, true, false);

			expect(queue.songs.length).toBe(50);
			expect(new Set(queue.songs).size).toBe(50);
		});

		test('shuffle preserves current playing song at index 0 and shuffles remaining tracks', () => {
			const songs = ['current_playing.mp3', 'song_1.mp3', 'song_2.mp3', 'song_3.mp3', 'song_4.mp3'];
			queue.setPlaylist(songs, false, false);
			queue.index = 0;

			queue.shuffle();

			expect(queue.songs[0]).toBe('current_playing.mp3');
			expect(queue.songs.length).toBe(5);
			expect(new Set(queue.songs).size).toBe(5);
		});

		test('shuffle does not inject undefined when index is out of bounds', () => {
			queue.setPlaylist(['a.mp3', 'b.mp3', 'c.mp3']);
			queue.index = queue.songs.length;

			queue.shuffle();

			expect(queue.index).toBe(0);
			expect(queue.songs.length).toBe(3);
			expect(queue.songs.every((s) => typeof s === 'string')).toBe(true);
		});
	});

	describe('VOICE-HIGH-04 & Circuit Breaker: Consecutive Error Halting', () => {
		test('increments consecutiveErrors on player error and halts playback after 3 failures', () => {
			expect(queue.consecutiveErrors).toBe(0);

			queue.player.emit('error', new Error('Decode error 1'));
			expect(queue.consecutiveErrors).toBe(1);
			expect(queue.idleTimer).toBeNull();

			queue.player.emit('error', new Error('Decode error 2'));
			expect(queue.consecutiveErrors).toBe(2);
			expect(queue.idleTimer).toBeNull();

			queue.player.emit('error', new Error('Decode error 3'));
			expect(queue.consecutiveErrors).toBe(3);
			expect(queue.idleTimer).not.toBeNull();
		});

		test('trips circuit breaker on 3 immediate Buffering -> Idle failures without error event', async () => {
			queue.setPlaylist(['missing_a.mp3', 'missing_b.mp3', 'missing_c.mp3']);
			queue.hasPlayedCurrentTrack = false;

			await queue.handleIdle({ status: AudioPlayerStatus.Buffering });
			expect(queue.consecutiveErrors).toBe(1);
			await queue.handleIdle({ status: AudioPlayerStatus.Buffering });
			expect(queue.consecutiveErrors).toBe(2);
			await queue.handleIdle({ status: AudioPlayerStatus.Buffering });
			expect(queue.consecutiveErrors).toBe(3);
			expect(queue.idleTimer).not.toBeNull();
		});

		test('resets consecutiveErrors to 0 and clears idleTimer (but NOT emptyChannelTimer) on Playing', () => {
			queue.consecutiveErrors = 2;
			queue.startIdleTimer(60000);
			queue.startEmptyChannelTimer(60000);

			queue.player.emit(AudioPlayerStatus.Playing);

			expect(queue.consecutiveErrors).toBe(0);
			expect(queue.idleTimer).toBeNull();
			expect(queue.emptyChannelTimer).not.toBeNull();
		});
	});

	describe('Playlist repeat setting', () => {
		test('stops at end of playlist and starts idle timer when repeat is false', async () => {
			await saveConfig({
				[mockGuild.id]: {
					settings: { repeat: false, shuffle: false },
				},
			});

			queue.setPlaylist(['only_song.mp3'], false, false);
			queue.index = 0;
			queue.hasPlayedCurrentTrack = true;

			await queue.handleIdle({ status: AudioPlayerStatus.Playing });
			expect(queue.idleTimer).not.toBeNull();
		});
	});

	describe('VOICE-HIGH-01: Dual Queue Advancement Prevention', () => {
		test('player error event does not manually advance index directly', () => {
			queue.setPlaylist(['song1.mp3', 'song2.mp3', 'song3.mp3']);
			queue.index = 0;

			queue.player.emit('error', new Error('Stream decode fault'));

			expect(queue.index).toBe(0);
		});
	});

	describe('VOICE-HIGH-02: Synchronous Call Stack Overflow Prevention', () => {
		test('play() iterates through missing/unplayable tracks iteratively and returns false', async () => {
			const missingSongs = Array.from({ length: 100 }, (_, i) => `ghost_track_${i}.mp3`);
			queue.setPlaylist(missingSongs);

			const started = await queue.play();

			expect(started).toBe(false);
			expect(queue.idleTimer).not.toBeNull();
		});
	});

	describe('VOICE-MED-01: Inactivity Idle Timeout', () => {
		test('startIdleTimer triggers clean queue destruction upon timeout expiry', async () => {
			queue.startIdleTimer(50);

			expect(queue.isDestroyed).toBe(false);
			await new Promise((resolve) => setTimeout(resolve, 80));

			expect(queue.isDestroyed).toBe(true);
			expect(mockGuild.client.musicQueues.has(mockGuild.id)).toBe(false);
		});

		test('clearIdleTimer cancels pending timeout', async () => {
			queue.startIdleTimer(50);
			queue.clearIdleTimer();

			expect(queue.idleTimer).toBeNull();
			await new Promise((resolve) => setTimeout(resolve, 80));

			expect(queue.isDestroyed).toBe(false);
		});
	});

	describe('VOICE-HIGH-03 & Connection Reuse Teardown', () => {
		test('destroy({ destroyConnection: false }) preserves VoiceConnection for same-channel reuse', () => {
			const conn = queue.connection;
			queue.destroy({ destroyConnection: false });

			expect(queue.isDestroyed).toBe(true);
			expect(conn.state.status).not.toBe(VoiceConnectionStatus.Destroyed);
			expect(mockGuild.client.musicQueues.has(mockGuild.id)).toBe(false);

			conn.destroy();
		});

		test('stop() removes player listeners, halts audio, and destroys queue', () => {
			queue.setPlaylist(['track1.mp3', 'track2.mp3']);
			queue.stop();

			expect(queue.isDestroyed).toBe(true);
			expect(mockGuild.client.musicQueues.has(mockGuild.id)).toBe(false);
			expect(mockGuild.client.musicQueue.has(mockGuild.id)).toBe(false);
		});

		test('destroy() is idempotent and handles multiple calls gracefully', () => {
			expect(queue.isDestroyed).toBe(false);

			queue.destroy();
			expect(queue.isDestroyed).toBe(true);

			expect(() => queue.destroy()).not.toThrow();
			expect(queue.isDestroyed).toBe(true);
		});
	});

	describe('Reconnect Resilience, Wake, Playback Resume & Error Throttling', () => {
		test('handleDisconnect retries through AdapterUnavailable until gateway recovers and reaches Ready', async () => {
			let allowSend = false;
			let sendAttempts = 0;
			const sharedMap = new Map();
			const reconnectGuild = {
				id: `guild_reconnect_${Date.now()}`,
				name: 'Reconnect Guild',
				voiceAdapterCreator: () => ({
					sendPayload: () => {
						sendAttempts++;
						return allowSend;
					},
					destroy: () => {
						// Mock destroy
					},
				}),
				client: {
					musicQueues: sharedMap,
					musicQueue: sharedMap,
				},
			};

			const rq = new GuildQueue(reconnectGuild, mockTextChannel, mockVoiceChannel);
			rq.reconnectInitialWaitMs = 20;
			rq.reconnectBaseDelayMs = 25;
			rq.reconnectMaxDelayMs = 50;
			rq.reconnectReadyTimeoutMs = 200;
			rq.maxReconnectAttempts = 5;

			try {
				rq.connection.state = {
					...rq.connection.state,
					status: VoiceConnectionStatus.Disconnected,
					reason: VoiceConnectionDisconnectReason.WebSocketClose,
					closeCode: 4000,
				};

				const disconnectPromise = rq.handleDisconnect(
					{ status: VoiceConnectionStatus.Ready },
					{ status: VoiceConnectionStatus.Disconnected, reason: VoiceConnectionDisconnectReason.WebSocketClose, closeCode: 4000 },
				);

				await new Promise((resolve) => setTimeout(resolve, 60));
				expect(rq.isDestroyed).toBe(false);
				expect(rq.isReconnecting).toBe(true);
				expect(sendAttempts).toBeGreaterThanOrEqual(2);

				allowSend = true;
				const origRejoin = rq.connection.rejoin.bind(rq.connection);
				rq.connection.rejoin = () => {
					const ok = origRejoin();
					if (ok) {
						setTimeout(() => {
							if (!rq.isDestroyed) {
								rq.connection.state = {
									...rq.connection.state,
									status: VoiceConnectionStatus.Ready,
								};
							}
						}, 10);
					}
					return ok;
				};
				rq.wakeReconnect();

				await disconnectPromise;

				expect(rq.isDestroyed).toBe(false);
				expect(rq.isReconnecting).toBe(false);
				expect(rq.connection.state.status).toBe(VoiceConnectionStatus.Ready);
			}
			finally {
				if (!rq.isDestroyed) rq.destroy();
			}
		});

		test('handleDisconnect aborts cleanly and destroys when VoiceConnection is Destroyed', async () => {
			await saveConfig({
				[mockGuild.id]: {
					settings: { autoVC: true },
				},
			});

			queue.reconnectInitialWaitMs = 15;
			queue.reconnectBaseDelayMs = 20;
			queue.reconnectReadyTimeoutMs = 50;

			queue.connection.state = {
				status: VoiceConnectionStatus.Destroyed,
			};

			await queue.handleDisconnect(
				{ status: VoiceConnectionStatus.Ready },
				{ status: VoiceConnectionStatus.Disconnected, reason: VoiceConnectionDisconnectReason.WebSocketClose, closeCode: 4000 },
			);

			expect(queue.isReconnecting).toBe(false);
			expect(queue.isDestroyed).toBe(true);
		});

		test('wakeReconnect immediately wakes an in-flight reconnect backoff timer', async () => {
			const start = Date.now();
			const sleepPromise = queue.sleepReconnect(10000);
			setTimeout(() => queue.wakeReconnect(), 20);
			await sleepPromise;
			const elapsed = Date.now() - start;

			expect(elapsed).toBeLessThan(1000);
			expect(queue.reconnectTimer).toBeNull();
		});

		test('handleIdle while reconnecting sets pendingPlayOnReady and resumes playback on Ready', async () => {
			queue.setPlaylist(['track_1.mp3', 'track_2.mp3'], false, false);
			queue.index = 0;
			queue.hasPlayedCurrentTrack = true;
			queue.isReconnecting = true;

			let playCalls = 0;
			queue.play = async () => {
				playCalls++;
				return true;
			};

			await queue.handleIdle({ status: AudioPlayerStatus.Playing });
			expect(queue.index).toBe(1);
			expect(queue.pendingPlayOnReady).toBe(true);
			expect(playCalls).toBe(0);

			queue.isReconnecting = false;
			queue.connection.emit(VoiceConnectionStatus.Ready, {}, { status: VoiceConnectionStatus.Ready });
			await new Promise((resolve) => setTimeout(resolve, 10));

			expect(queue.pendingPlayOnReady).toBe(false);
			expect(playCalls).toBe(1);
		});

		test('detachSafeVoiceListeners removes safe error listener when GuildQueue takes over a reused connection', () => {
			const conn = queue.connection;
			queue.destroy({ destroyConnection: false });

			attachSafeVoiceListeners(conn, mockGuild.id);
			expect(conn.listenerCount('error')).toBe(1);

			const reusedQueue = new GuildQueue(mockGuild, mockTextChannel, mockVoiceChannel);
			try {
				expect(reusedQueue.connection).toBe(conn);
				expect(conn.listenerCount('error')).toBe(1);
			}
			finally {
				reusedQueue.destroy();
			}
		});

		test('_onConnError throttles duplicate identical error messages within throttle window', () => {
			queue.errorThrottleWindowMs = 10000;
			const originalConsoleError = console.error;
			const logged = [];
			console.error = (...args) => {
				logged.push(args.join(' '));
			};

			try {
				const err = new Error('EHOSTUNREACH: host is unreachable, recv');
				queue.connection.emit('error', err);
				queue.connection.emit('error', err);
				queue.connection.emit('error', err);
				queue.connection.emit('error', err);

				expect(logged.length).toBe(1);
				expect(queue.suppressedConnErrors).toBe(3);

				queue.connection.emit(VoiceConnectionStatus.Ready, {}, { status: VoiceConnectionStatus.Ready });
				expect(logged.length).toBe(2);
				expect(logged[1]).toContain('Suppressed 3 repeated VoiceConnection errors');
				expect(queue.suppressedConnErrors).toBe(0);
			}
			finally {
				console.error = originalConsoleError;
			}
		});
	});
});
