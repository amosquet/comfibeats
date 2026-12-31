const { SlashCommandBuilder, MessageFlags, InteractionContextType } = require('discord.js');
const path = require('node:path');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { getConfig } = require('../../utils/configManager');
const { resolvePlaylistFile, sanitizeBackticks } = require('../../utils/validation');
const { checkVoiceProximity } = require('../../utils/permissions');
const { attachSafeVoiceListeners } = require('../../utils/voice');
const { clearGuildManuallyStopped } = require('../../utils/autoJoin');
const { GuildQueue } = require('../../structures/GuildQueue');
const { captureException } = require('../../utils/sentry');

module.exports = {
	data: new SlashCommandBuilder()
		.setName('playlist')
		.setDescription('Plays a playlist from the playlists folder')
		.setContexts(InteractionContextType.Guild)
		.addStringOption((option) =>
			option
				.setName('name')
				.setDescription('The name of the playlist file (e.g. myplaylist.json)')
				.setMaxLength(120)
				.setRequired(true),
		),
	async execute(interaction) {
		if (!interaction.guild) {
			return interaction.reply({
				content: 'This command can only be used in a server.',
				flags: MessageFlags.Ephemeral,
			});
		}

		const proximity = checkVoiceProximity(interaction);
		if (!proximity.allowed) {
			return interaction.reply({
				content: proximity.message,
				flags: MessageFlags.Ephemeral,
			});
		}

		const rawPlaylistName = interaction.options.getString('name', true);
		const playlistDir = path.resolve(__dirname, '../../playlists');
		const resolved = resolvePlaylistFile(rawPlaylistName, playlistDir);

		if (!resolved.valid) {
			return interaction.reply({
				content: resolved.error || 'Invalid playlist name specified.',
				flags: MessageFlags.Ephemeral,
			});
		}

		if (!existsSync(resolved.path)) {
			return interaction.reply({
				content: `Could not find playlist: \`${sanitizeBackticks(resolved.name)}\` in the playlists directory.`,
				flags: MessageFlags.Ephemeral,
			});
		}

		await interaction.deferReply();

		let playlist;
		try {
			const data = await fs.readFile(resolved.path, 'utf8');
			playlist = JSON.parse(data);
		}
		catch (error) {
			captureException(error);
			console.error('[playlist.js] Error parsing playlist:', error);
			return interaction.editReply({
				content: 'The requested playlist file could not be parsed.',
			});
		}

		if (!Array.isArray(playlist) || playlist.length === 0) {
			return interaction.editReply({
				content: 'Playlist is empty or invalid.',
			});
		}

		let shuffleEnabled = false;
		let repeatEnabled = true;
		try {
			const config = await getConfig();
			const guildSettings = config[interaction.guild.id]?.settings;
			shuffleEnabled = guildSettings?.shuffle === true;
			repeatEnabled = guildSettings?.repeat !== false;
		}
		catch (err) {
			console.error('[playlist.js] Error reading config for shuffle/repeat:', err);
		}

		const started = await startMusicPlayback(
			interaction,
			proximity.channel,
			playlist,
			shuffleEnabled,
		);

		if (!started) {
			return interaction.editReply({
				content: `Could not play any tracks from playlist \`${sanitizeBackticks(resolved.name)}\`.`,
			});
		}

		const modeFlags = [
			repeatEnabled ? 'Looping enabled' : 'Looping disabled',
			...(shuffleEnabled ? ['Shuffle enabled'] : []),
		].join(', ');

		await interaction.editReply(
			`Starting playlist: \`${sanitizeBackticks(resolved.name)}\` with ${playlist.length} songs. (${modeFlags})`,
		);
	},
	startMusicPlayback,
};

async function startMusicPlayback(
	interaction,
	channel,
	playlist,
	shuffleEnabled = false,
) {
	const guild = interaction.guild;
	const guildId = guild.id;
	const client = interaction.client;
	clearGuildManuallyStopped(client, guildId);

	// Always preserve the VoiceConnection across handoff so GuildQueue can reuse or move it without a disconnect/rejoin race
	const existingQueue =
		client.musicQueues?.get(guildId) || client.musicQueue?.get(guildId);
	if (existingQueue) {
		if (typeof existingQueue.destroy === 'function') {
			if (existingQueue.connection) {
				attachSafeVoiceListeners(existingQueue.connection, guildId);
			}
			existingQueue.destroy({ destroyConnection: false });
		}
		else if (existingQueue.player) {
			existingQueue.player.removeAllListeners();
			existingQueue.player.stop(true);
			client.musicQueue?.delete(guildId);
		}
	}

	if (!client.musicQueues) {
		client.musicQueues = new Map();
	}
	if (!client.musicQueue) {
		client.musicQueue = client.musicQueues;
	}

	const textChannel = interaction.channel || interaction.textChannel;
	const queue = new GuildQueue(guild, textChannel, channel);
	queue.setPlaylist(playlist, shuffleEnabled, false);

	try {
		return await queue.play();
	}
	catch (err) {
		captureException(err);
		console.error('[playlist.js] Error in queue.play():', err);
		queue.destroy();
		return false;
	}
}
