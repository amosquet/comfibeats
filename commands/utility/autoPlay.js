const { SlashCommandBuilder, MessageFlags, InteractionContextType } = require('discord.js');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { startMusicPlayback } = require('../music/playlist.js');
const { getConfig } = require('../../utils/configManager');
const { captureException } = require('../../utils/sentry');
const { checkModPermission } = require('../../utils/permissions');
const { getAudioDir } = require('../../utils/fileSearch');
const {
	SUPPORTED_AUDIO_EXTENSIONS,
	resolvePlaylistFile,
	validateVoiceChannel,
	sanitizeBackticks,
} = require('../../utils/validation');

module.exports = {
	data: new SlashCommandBuilder()
		.setName('autoplay')
		.setDescription('Automatically plays the default playlist or all tracks.')
		.setContexts(InteractionContextType.Guild),
	async execute(interaction) {
		if (!interaction.guild) {
			return interaction.reply({
				content: 'This command can only be used in a server.',
				flags: MessageFlags.Ephemeral,
			});
		}

		if (!(await checkModPermission(interaction))) {
			return interaction.reply({
				content: 'You do not have permission to use this command.',
				flags: MessageFlags.Ephemeral,
			});
		}

		await interaction.deferReply();

		const guildId = interaction.guild.id;
		let playlist = [];
		let playlistName = '';

		let config = {};
		try {
			config = await getConfig();
		}
		catch (err) {
			captureException(err);
			console.error('[autoPlay.js] Error loading configuration:', err);
		}

		// 1. Check for default playlist in config
		if (config[guildId]?.settings?.defaultPlaylist) {
			const defaultPlaylistName = config[guildId].settings.defaultPlaylist;
			const playlistDir = path.resolve(__dirname, '../../playlists');
			const resolved = resolvePlaylistFile(defaultPlaylistName, playlistDir);

			if (resolved.valid && existsSync(resolved.path)) {
				try {
					const data = await fs.readFile(resolved.path, 'utf8');
					const parsed = JSON.parse(data);
					if (Array.isArray(parsed) && parsed.length > 0) {
						playlist = parsed;
						playlistName = resolved.name;
					}
				}
				catch (err) {
					captureException(err);
					console.error('[autoPlay.js] Error parsing default playlist:', err);
				}
			}
		}

		// 2. Fallback: recursive deep scan on audio/
		if (playlist.length === 0) {
			const audioDir = getAudioDir();
			if (existsSync(audioDir)) {
				try {
					const scanRecursive = async (dir) => {
						const entries = await fs.readdir(dir, { withFileTypes: true });
						const files = [];
						for (const entry of entries) {
							if (entry.isSymbolicLink()) continue;
							const fullPath = path.join(dir, entry.name);
							if (entry.isDirectory()) {
								files.push(...(await scanRecursive(fullPath)));
							}
							else if (entry.isFile()) {
								const ext = path.extname(entry.name).toLowerCase();
								if (SUPPORTED_AUDIO_EXTENSIONS.includes(ext)) {
									files.push(path.relative(audioDir, fullPath));
								}
							}
						}
						return files;
					};

					playlist = await scanRecursive(audioDir);
					playlistName = 'All Tracks (Deep Scan)';
				}
				catch (err) {
					captureException(err);
					console.error('[autoPlay.js] Error deep scanning audio directory:', err);
				}
			}
		}

		if (playlist.length === 0) {
			return interaction.editReply({
				content: 'No default playlist set and no playable audio files found in library.',
			});
		}

		// 3. Determine and validate target voice channel
		let channel = interaction.member?.voice?.channel;
		if (!channel) {
			const me = interaction.guild.members.me;
			if (me?.voice?.channel) {
				channel = me.voice.channel;
			}
			else if (config[guildId]?.settings?.vcId) {
				const vcCheck = validateVoiceChannel(
					interaction.guild,
					config[guildId].settings.vcId,
					interaction.member,
				);
				if (vcCheck.valid) {
					channel = vcCheck.channel;
				}
			}
		}

		if (!channel || (typeof channel.isVoiceBased === 'function' && !channel.isVoiceBased())) {
			return interaction.editReply({
				content: 'Could not determine a valid voice channel. Please join a voice channel or set a default one.',
			});
		}

		const shuffleEnabled = config[guildId]?.settings?.shuffle === true;
		const started = await startMusicPlayback(interaction, channel, playlist, shuffleEnabled);

		if (!started) {
			return interaction.editReply({
				content: `Could not play any tracks from \`${sanitizeBackticks(playlistName)}\`.`,
			});
		}

		await interaction.editReply(
			`Auto-playing: \`${sanitizeBackticks(playlistName)}\` with ${playlist.length} songs${
				shuffleEnabled ? ' (Shuffle enabled)' : ''
			}.`,
		);
	},
};
