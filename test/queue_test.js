const { describe, test, expect, beforeEach, afterEach, beforeAll, afterAll } = require('bun:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AudioPlayerStatus, VoiceConnectionStatus } = require('@discordjs/voice');
const { GuildQueue } = require('../structures/GuildQueue');
const { saveConfig, _resetCacheForTesting } = require('../utils/configManager');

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
});
