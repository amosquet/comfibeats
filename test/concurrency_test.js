const { describe, test, expect, beforeAll, afterAll, beforeEach } = require('bun:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
	getConfig,
	updateConfig,
	saveConfig,
	getGuildSettings,
	_resetCacheForTesting,
} = require('../utils/configManager');

describe('Concurrency & State Verification: AtomicConfigManager', () => {
	let tempDir;
	let tempConfigPath;
	let originalEnvPath;

	beforeAll(() => {
		originalEnvPath = process.env.GUILD_SETTINGS_PATH;
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'comfibeats-config-test-'));
		tempConfigPath = path.join(tempDir, 'guild_settings.json');
		process.env.GUILD_SETTINGS_PATH = tempConfigPath;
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
	});

	test('CONC-CRIT-01: 50 concurrent updates across distinct guilds succeed with zero lost updates', async () => {
		const CONCURRENT_COUNT = 50;
		const promises = [];

		for (let i = 1; i <= CONCURRENT_COUNT; i++) {
			const guildId = `guild_${i}`;
			promises.push(
				updateConfig((draft) => {
					draft[guildId] = {
						settings: {
							autoVC: true,
							guildIndex: i,
							defaultPlaylist: `playlist_${i}`,
						},
					};
				}),
			);
		}

		await Promise.all(promises);

		const finalConfig = await getConfig();
		expect(Object.keys(finalConfig).length).toBe(CONCURRENT_COUNT);

		for (let i = 1; i <= CONCURRENT_COUNT; i++) {
			const guildId = `guild_${i}`;
			expect(finalConfig[guildId]).toBeDefined();
			expect(finalConfig[guildId].settings.guildIndex).toBe(i);
			expect(finalConfig[guildId].settings.defaultPlaylist).toBe(`playlist_${i}`);
		}

		const diskRaw = fs.readFileSync(tempConfigPath, 'utf8');
		const diskParsed = JSON.parse(diskRaw);
		expect(Object.keys(diskParsed).length).toBe(CONCURRENT_COUNT);
	});

	test('CONC-CRIT-01: 30 concurrent increments on a shared counter preserve strict serial consistency', async () => {
		const INCREMENT_COUNT = 30;
		const targetGuild = 'shared_counter_guild';

		await updateConfig((draft) => {
			draft[targetGuild] = { settings: { counter: 0 } };
		});

		const promises = [];
		for (let i = 0; i < INCREMENT_COUNT; i++) {
			promises.push(
				updateConfig((draft) => {
					draft[targetGuild].settings.counter = (draft[targetGuild].settings.counter || 0) + 1;
				}),
			);
		}

		await Promise.all(promises);

		const finalConfig = await getConfig();
		expect(finalConfig[targetGuild].settings.counter).toBe(INCREMENT_COUNT);
	});

	test('CONC-CRIT-01: Mutex resilience ensures failing mutators do not poison subsequent queue tasks', async () => {
		const targetGuild = 'poison_test_guild';

		await updateConfig((draft) => {
			draft[targetGuild] = { settings: { status: 'initial' } };
		});

		let caughtError = null;
		try {
			await updateConfig(() => {
				throw new Error('Simulated mutator fatal exception');
			});
		}
		catch (err) {
			caughtError = err;
		}

		expect(caughtError).toBeDefined();
		expect(caughtError.message).toBe('Simulated mutator fatal exception');

		const afterFailed = await getConfig();
		expect(afterFailed[targetGuild].settings.status).toBe('initial');

		const nextPromises = [];
		for (let i = 1; i <= 10; i++) {
			nextPromises.push(
				updateConfig((draft) => {
					draft[targetGuild].settings[`subsequent_${i}`] = true;
				}),
			);
		}

		await Promise.all(nextPromises);

		const finalConfig = await getConfig();
		expect(finalConfig[targetGuild].settings.status).toBe('initial');
		for (let i = 1; i <= 10; i++) {
			expect(finalConfig[targetGuild].settings[`subsequent_${i}`]).toBe(true);
		}
	});

	test('CONC-HIGH-01: Temp files are atomically renamed and no orphan temp files remain', async () => {
		await updateConfig((draft) => {
			draft.atomic_test = { timestamp: Date.now() };
		});

		const dirFiles = fs.readdirSync(tempDir);
		const orphanTmpFiles = dirFiles.filter((f) => f.includes('.tmp.'));
		expect(orphanTmpFiles.length).toBe(0);

		const fileContent = fs.readFileSync(tempConfigPath, 'utf8');
		expect(() => JSON.parse(fileContent)).not.toThrow();
	});

	test('cold-start concurrent getConfig() and updateConfig() never lose updates', async () => {
		fs.writeFileSync(tempConfigPath, JSON.stringify({ initial: { settings: { v: 1 } } }), 'utf8');
		_resetCacheForTesting();

		const readPromise = getConfig();
		const writePromise = updateConfig((draft) => {
			draft.added = { settings: { v: 2 } };
		});

		await Promise.all([readPromise, writePromise]);

		const finalConfig = await getConfig();
		expect(finalConfig.initial.settings.v).toBe(1);
		expect(finalConfig.added.settings.v).toBe(2);
	});

	test('strips prototype pollution keys when loading or saving config', async () => {
		const raw = '{"safe": {"settings": {"ok": true}}, "__proto__": {"polluted": true}, "constructor": {"x": 1}}';
		fs.writeFileSync(tempConfigPath, raw, 'utf8');
		_resetCacheForTesting();

		const loaded = await getConfig();
		expect(loaded.safe.settings.ok).toBe(true);
		expect(({}).polluted).toBeUndefined();
		expect(Object.prototype.hasOwnProperty.call(loaded, '__proto__')).toBe(false);
		expect(Object.prototype.hasOwnProperty.call(loaded, 'constructor')).toBe(false);
	});

	test('getConfig() returns a deep clone that cannot mutate in-memory cache', async () => {
		await updateConfig((draft) => {
			draft.immutable_guild = { settings: { value: 'original' } };
		});

		const snapshot1 = await getConfig();
		snapshot1.immutable_guild.settings.value = 'tampered_externally';

		const snapshot2 = await getConfig();
		expect(snapshot2.immutable_guild.settings.value).toBe('original');
	});

	test('getGuildSettings() retrieves existing or initializes empty settings correctly', async () => {
		await updateConfig((draft) => {
			draft.existing_guild = { settings: { repeat: true, shuffle: false } };
		});

		const settingsExisting = await getGuildSettings('existing_guild');
		expect(settingsExisting.repeat).toBe(true);
		expect(settingsExisting.shuffle).toBe(false);

		const settingsNew = await getGuildSettings('non_existent_guild');
		expect(settingsNew).toEqual({});
	});
});
