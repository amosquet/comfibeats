const { SlashCommandBuilder, MessageFlags, InteractionContextType } = require('discord.js');
const { joinVoiceChannel } = require('@discordjs/voice');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { updateConfig } = require('../../utils/configManager');
const { captureException } = require('../../utils/sentry');
const { checkModPermission } = require('../../utils/permissions');
const { resolvePlaylistFile, validateVoiceChannel, sanitizeBackticks } = require('../../utils/validation');
const { scanAudioFilesAsync } = require('../../utils/fileSearch');
const { attachSafeVoiceListeners } = require('../../utils/voice');
const { clearGuildManuallyStopped } = require('../../utils/autoJoin');
const { startMusicPlayback } = require('../music/playlist.js');

module.exports = {
	data: new SlashCommandBuilder()
		.setName('autojoin')
		.setDescription('Toggles auto-join for the default voice channel.')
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

		const guildId = interaction.guild.id;
		let newAutoVC = false;
		let targetChannelId = null;
		let autoPlayEnabled = false;
		let defaultPlaylist = null;
		let shuffleEnabled = false;

		try {
			await updateConfig((draft) => {
				if (!draft[guildId]) {
					draft[guildId] = {
						settings: {
							autoVC: false,
							vcId: null,
						},
					};
				}
				if (!draft[guildId].settings) {
					draft[guildId].settings = {};
				}

				const currentAutoVC = draft[guildId].settings.autoVC || false;
				newAutoVC = !currentAutoVC;
				draft[guildId].settings.autoVC = newAutoVC;
				targetChannelId = draft[guildId].settings.vcId;
				autoPlayEnabled = Boolean(draft[guildId].settings.autoPlay);
				defaultPlaylist = draft[guildId].settings.defaultPlaylist;
				shuffleEnabled = draft[guildId].settings.shuffle === true;
			});
		}
		catch (err) {
			captureException(err);
			console.error('[autoJoin.js] Error saving config:', err);
			return interaction.reply({
				content: 'Failed to save settings.',
				flags: MessageFlags.Ephemeral,
			});
		}

		await interaction.deferReply();

		let replyMessage = `Auto-join has been turned **${newAutoVC ? 'ON' : 'OFF'}**.`;

		if (newAutoVC) {
			clearGuildManuallyStopped(interaction.client, guildId);
			if (targetChannelId) {
				const vcCheck = validateVoiceChannel(interaction.guild, targetChannelId, interaction.member);
				if (!vcCheck.valid) {
					replyMessage += ` Could not auto-join: ${vcCheck.error}`;
				}
				else {
					let startedAutoPlay = false;

					if (autoPlayEnabled) {
						let songs = [];
						let label = '';
						if (defaultPlaylist) {
							const playlistDir = path.resolve(__dirname, '../../playlists');
							const resolved = resolvePlaylistFile(defaultPlaylist, playlistDir);
							if (resolved.valid && existsSync(resolved.path)) {
								try {
									const parsed = JSON.parse(await fs.readFile(resolved.path, 'utf8'));
									if (Array.isArray(parsed) && parsed.length > 0) {
										songs = parsed;
										label = resolved.name;
									}
								}
								catch (err) {
									captureException(err);
									console.error('[autoJoin.js] Error reading default playlist:', err);
								}
							}
						}

						if (songs.length === 0) {
							songs = await scanAudioFilesAsync();
							label = 'All Tracks (Deep Scan)';
						}

						if (songs.length > 0) {
							startedAutoPlay = await startMusicPlayback(
								interaction,
								vcCheck.channel,
								songs,
								shuffleEnabled,
							);
							if (startedAutoPlay) {
								replyMessage += ` Joined <#${vcCheck.channel.id}> and started auto-playing \`${sanitizeBackticks(label)}\` (${songs.length} tracks).`;
							}
						}
					}

					if (!startedAutoPlay) {
						try {
							const connection = joinVoiceChannel({
								channelId: vcCheck.channel.id,
								guildId: guildId,
								adapterCreator: interaction.guild.voiceAdapterCreator,
							});
							attachSafeVoiceListeners(connection, guildId);
							replyMessage += ` Joining voice channel <#${vcCheck.channel.id}>.`;
						}
						catch (error) {
							captureException(error);
							console.error('[autoJoin.js] Failed to join voice channel:', error);
							replyMessage += ' Failed to join voice channel.';
						}
					}
				}
			}
			else {
				replyMessage += ' No default voice channel set. Use `/setvc` to set one.';
			}
		}

		await interaction.editReply(replyMessage);
	},
};
