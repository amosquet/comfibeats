const {
	initSentry,
	captureException,
	captureMessage,
	closeSentry,
} = require('./utils/sentry');
const { flushWrites } = require('./utils/configManager');
const { handleShardRecovered } = require('./utils/autoJoin');

initSentry();

let isShuttingDown = false;

process.on('unhandledRejection', (reason, promise) => {
	console.error('Unhandled Rejection at:', promise, 'reason:', reason);
	captureException(reason);
});

process.on('uncaughtException', async (error) => {
	console.error('Uncaught Exception:', error);
	captureException(error);
	if (!isShuttingDown) {
		isShuttingDown = true;
		await closeSentry(2000);
		process.exit(1);
	}
});

process.on('warning', (warning) => {
	console.warn(`[Process Warning] ${warning.name}: ${warning.message}`);
	captureMessage(warning.message, {
		level: 'warning',
		extra: {
			name: warning.name,
			stack: warning.stack,
		},
	});
});

const fs = require('node:fs');
const path = require('node:path');
const { Client, Events, GatewayIntentBits, Collection } = require('discord.js');
const token = process.env.DISCORD_AUTH;

// Set FFMPEG_PATH only when ffmpeg-static provides a valid binary path
const ffmpegPath = require('ffmpeg-static');
if (ffmpegPath) {
	process.env.FFMPEG_PATH = ffmpegPath;
}

const client = new Client({
	intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
	allowedMentions: { parse: [] },
});

client.musicQueues = new Map();
client.musicQueue = client.musicQueues;
client.cooldowns = new Map();

client.on(Events.Error, (error) => {
	console.error('Discord Client Error:', error);
	captureException(error);
});

client.on(Events.Warn, (info) => {
	console.warn('Discord Client Warning:', info);
	captureMessage(info, { level: 'warning' });
});

client.on(Events.ShardResume, (shardId) => {
	handleShardRecovered(client, shardId, 'ShardResume').catch((err) => {
		console.error('Unhandled error in ShardResume recovery:', err);
		captureException(err);
	});
});

client.on(Events.ShardReady, (shardId) => {
	handleShardRecovered(client, shardId, 'ShardReady').catch((err) => {
		console.error('Unhandled error in ShardReady recovery:', err);
		captureException(err);
	});
});

client.commands = new Collection();
const foldersPath = path.join(__dirname, 'commands');
if (fs.existsSync(foldersPath)) {
	const commandFolders = fs.readdirSync(foldersPath);

	for (const folder of commandFolders) {
		const commandsPath = path.join(foldersPath, folder);
		if (!fs.statSync(commandsPath).isDirectory()) continue;
		const commandFiles = fs
			.readdirSync(commandsPath)
			.filter((file) => file.endsWith('.js'));
		for (const file of commandFiles) {
			const filePath = path.join(commandsPath, file);
			try {
				const command = require(filePath);
				if ('data' in command && 'execute' in command) {
					command.filePath = filePath;
					client.commands.set(command.data.name, command);
				}
				else {
					console.warn(
						`[WARNING] The command at ${filePath} is missing a required "data" or "execute" property.`,
					);
				}
			}
			catch (err) {
				console.error(`Failed to load command at ${filePath}:`, err);
				captureException(err);
			}
		}
	}
}

const eventsPath = path.join(__dirname, 'events');
if (fs.existsSync(eventsPath)) {
	const eventFiles = fs
		.readdirSync(eventsPath)
		.filter((file) => file.endsWith('.js'));

	for (const file of eventFiles) {
		const filePath = path.join(eventsPath, file);
		try {
			const event = require(filePath);
			const runner = (...args) => {
				Promise.resolve(event.execute(...args)).catch((err) => {
					console.error(`Unhandled error in event ${event.name}:`, err);
					captureException(err);
				});
			};
			if (event.once) {
				client.once(event.name, runner);
			}
			else {
				client.on(event.name, runner);
			}
		}
		catch (err) {
			console.error(`Failed to load event at ${filePath}:`, err);
			captureException(err);
		}
	}
}

async function shutdown(signal) {
	if (isShuttingDown) return;
	isShuttingDown = true;
	console.log(`Received ${signal}. Shutting down gracefully...`);

	for (const queue of client.musicQueues.values()) {
		try {
			if (typeof queue.destroy === 'function') {
				queue.destroy();
			}
		}
		catch (err) {
			console.error('Error destroying queue during shutdown:', err);
		}
	}

	await flushWrites();

	try {
		client.destroy();
	}
	catch (err) {
		console.error('Error destroying Discord client during shutdown:', err);
	}

	await closeSentry(2000);
	process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

if (token) {
	client.login(token).catch(async (err) => {
		console.error('Failed to login to Discord:', err);
		captureException(err);
		await closeSentry(2000);
		process.exit(1);
	});
}
else {
	console.warn('DISCORD_AUTH token is not set. Bot login skipped.');
}

module.exports = client;
