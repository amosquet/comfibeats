const { describe, test, expect, beforeAll, afterAll, beforeEach } = require('bun:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Collection, TeamMemberMembershipState, TeamMemberRole, MessageFlags } = require('discord.js');
const { checkBotOwner, checkVoiceProximity } = require('../utils/permissions');
const { saveConfig, _resetCacheForTesting } = require('../utils/configManager');
const interactionCreate = require('../events/interactionCreate');
const voiceStateUpdate = require('../events/voiceStateUpdate');

describe('Permissions & Event Handlers Verification', () => {
	let tempDir;
	let originalEnvPath;

	beforeAll(() => {
		originalEnvPath = process.env.GUILD_SETTINGS_PATH;
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'comfibeats-events-test-'));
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
	});

	describe('checkBotOwner()', () => {
		test('allows direct User application owner and rejects others', async () => {
			const ownerInteraction = {
				user: { id: '111111111111111111' },
				client: { application: { owner: { id: '111111111111111111' } } },
			};
			const otherInteraction = {
				user: { id: '222222222222222222' },
				client: { application: { owner: { id: '111111111111111111' } } },
			};

			expect(await checkBotOwner(ownerInteraction)).toBe(true);
			expect(await checkBotOwner(otherInteraction)).toBe(false);
		});

		test('allows accepted Team Admin/Developer but rejects ReadOnly and Invited members', async () => {
			const members = new Collection();
			members.set('admin_id', {
				membershipState: TeamMemberMembershipState.Accepted,
				role: TeamMemberRole.Admin,
			});
			members.set('dev_id', {
				membershipState: TeamMemberMembershipState.Accepted,
				role: TeamMemberRole.Developer,
			});
			members.set('readonly_id', {
				membershipState: TeamMemberMembershipState.Accepted,
				role: TeamMemberRole.ReadOnly,
			});
			members.set('invited_id', {
				membershipState: TeamMemberMembershipState.Invited,
				role: TeamMemberRole.Admin,
			});

			const makeInteraction = (userId) => ({
				user: { id: userId },
				client: { application: { owner: { members } } },
			});

			expect(await checkBotOwner(makeInteraction('admin_id'))).toBe(true);
			expect(await checkBotOwner(makeInteraction('dev_id'))).toBe(true);
			expect(await checkBotOwner(makeInteraction('readonly_id'))).toBe(false);
			expect(await checkBotOwner(makeInteraction('invited_id'))).toBe(false);
			expect(await checkBotOwner(makeInteraction('stranger_id'))).toBe(false);
		});
	});

	describe('checkVoiceProximity()', () => {
		test('rejects when user is not in a VC or in a different VC than bot', () => {
			const noVc = { member: { voice: { channel: null } }, guild: { members: { me: { voice: { channel: null } } } } };
			expect(checkVoiceProximity(noVc).allowed).toBe(false);

			const diffVc = {
				member: { voice: { channel: { id: '1' } } },
				guild: { members: { me: { voice: { channel: { id: '2' } } } } },
			};
			expect(checkVoiceProximity(diffVc).allowed).toBe(false);

			const sameVc = {
				member: { voice: { channel: { id: '2' } } },
				guild: { members: { me: { voice: { channel: { id: '2' } } } } },
			};
			expect(checkVoiceProximity(sameVc).allowed).toBe(true);
		});
	});

	describe('events/interactionCreate.js', () => {
		test('enforces per-user cooldowns', async () => {
			let execCount = 0;
			const replies = [];
			const commands = new Collection();
			commands.set('cool', {
				cooldown: 5,
				data: { name: 'cool' },
				async execute() {
					execCount++;
				},
			});

			const interaction = {
				isChatInputCommand: () => true,
				commandName: 'cool',
				user: { id: 'u1' },
				client: { commands, cooldowns: new Map() },
				async reply(payload) {
					replies.push(payload);
				},
			};

			await interactionCreate.execute(interaction);
			await interactionCreate.execute(interaction);

			expect(execCount).toBe(1);
			expect(replies.length).toBe(1);
			expect(replies[0].flags).toBe(MessageFlags.Ephemeral);
		});

		test('swallows errors when sending fallback error reply fails (e.g. expired interaction)', async () => {
			const commands = new Collection();
			commands.set('boom', {
				data: { name: 'boom' },
				async execute() {
					throw new Error('Command exploded');
				},
			});

			const interaction = {
				isChatInputCommand: () => true,
				commandName: 'boom',
				replied: false,
				deferred: false,
				user: { id: 'u2' },
				client: { commands, cooldowns: new Map() },
				async reply() {
					throw new Error('Unknown interaction 10062');
				},
			};

			await expect(interactionCreate.execute(interaction)).resolves.toBeUndefined();
		});
	});

	describe('events/voiceStateUpdate.js', () => {
		test('ignores voice state updates in unrelated channels and manages emptyChannelTimer when autoVC is off', async () => {
			let startCalls = 0;
			let clearCalls = 0;
			const queue = {
				startEmptyChannelTimer() {
					startCalls++;
				},
				clearEmptyChannelTimer() {
					clearCalls++;
				},
			};
			const musicQueues = new Map([['g1', queue]]);
			const botChannel = {
				id: 'bot_vc',
				members: new Collection(),
			};
			const makeState = (channelId) => ({
				id: 'user_1',
				channelId,
				guild: {
					id: 'g1',
					name: 'Guild',
					members: { me: { voice: { channel: botChannel } } },
				},
				client: { user: { id: 'bot_1' }, musicQueues, musicQueue: musicQueues },
			});

			// Unrelated channel event should be ignored
			await voiceStateUpdate.execute(makeState('other_vc'), makeState('other_vc_2'));
			expect(startCalls).toBe(0);
			expect(clearCalls).toBe(0);

			// Last human leaves bot's channel -> start empty channel timer
			await voiceStateUpdate.execute(makeState('bot_vc'), makeState(null));
			expect(startCalls).toBe(1);
			expect(clearCalls).toBe(0);

			// Human joins bot's channel -> clear empty channel timer
			botChannel.members.set('user_1', { user: { bot: false } });
			await voiceStateUpdate.execute(makeState(null), makeState('bot_vc'));
			expect(clearCalls).toBe(1);
		});

		test('does NOT start emptyChannelTimer when autoVC (24/7 mode) is enabled even if VC is empty', async () => {
			await saveConfig({
				g_247: {
					settings: { autoVC: true, autoPlay: true, vcId: 'bot_vc' },
				},
			});

			let startCalls = 0;
			let clearCalls = 0;
			const queue = {
				startEmptyChannelTimer() {
					startCalls++;
				},
				clearEmptyChannelTimer() {
					clearCalls++;
				},
			};
			const musicQueues = new Map([['g_247', queue]]);
			const botChannel = {
				id: 'bot_vc',
				members: new Collection(),
			};
			const makeState = (id, channelId) => ({
				id,
				channelId,
				guild: {
					id: 'g_247',
					name: '24/7 Guild',
					members: { me: { voice: { channel: botChannel } } },
				},
				client: { user: { id: 'bot_1' }, musicQueues, musicQueue: musicQueues },
			});

			// Bot itself joins empty VC on startup
			await voiceStateUpdate.execute(makeState('bot_1', null), makeState('bot_1', 'bot_vc'));
			expect(startCalls).toBe(0);
			expect(clearCalls).toBe(1);

			// Last human leaves VC -> bot must stay connected & keep playing
			await voiceStateUpdate.execute(makeState('user_1', 'bot_vc'), makeState('user_1', null));
			expect(startCalls).toBe(0);
			expect(clearCalls).toBe(2);
		});
	});
});
