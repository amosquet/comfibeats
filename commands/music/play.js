const fs = require('node:fs/promises');
const path = require('node:path');
const { SlashCommandBuilder, MessageFlags, InteractionContextType } = require('discord.js');
const { captureException } = require('../../utils/sentry');
const { getAudioDir, findAudioFileAsync } = require('../../utils/fileSearch');
const { sanitizeBackticks } = require('../../utils/validation');
const { checkVoiceProximity } = require('../../utils/permissions');
const { attachSafeVoiceListeners } = require('../../utils/voice');
const { clearGuildManuallyStopped } = require('../../utils/autoJoin');
const { GuildQueue } = require('../../structures/GuildQueue');

module.exports = {
	data: new SlashCommandBuilder()
		.setName('play')
		.setDescription('Plays a local audio file')
		.setContexts(InteractionContextType.Guild)
		.addStringOption((option) =>
			option
				.setName('filename')
				.setDescription('The name of the file in the audio directory')
				.setMaxLength(200)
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

		await interaction.deferReply();

		const filename = interaction.options.getString('filename', true);
		const safeDisplayInput = sanitizeBackticks(filename);
		const filePath = await findAudioFileAsync(filename);

		if (!filePath) {
			return interaction.editReply({
				content: `Could not find file: \`${safeDisplayInput}\` in the audio directory or its subfolders.`,
			});
		}

		try {
			const guildId = interaction.guild.id;
			clearGuildManuallyStopped(interaction.client, guildId);

			// Always preserve the VoiceConnection across handoff so GuildQueue can reuse or move it without a disconnect/rejoin race
			const existingQueue =
				interaction.client.musicQueues?.get(guildId) ||
				interaction.client.musicQueue?.get(guildId);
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
					interaction.client.musicQueue?.delete(guildId);
				}
			}

			if (!interaction.client.musicQueues) {
				interaction.client.musicQueues = new Map();
			}
			if (!interaction.client.musicQueue) {
				interaction.client.musicQueue = interaction.client.musicQueues;
			}

			const queue = new GuildQueue(
				interaction.guild,
				interaction.channel,
				proximity.channel,
			);

			const realAudioDir = await fs.realpath(getAudioDir());
			const relativeTrack = path.relative(realAudioDir, filePath);
			queue.setPlaylist([relativeTrack], false, true);
			const started = await queue.play();

			if (!started) {
				queue.destroy();
				return interaction.editReply({
					content: `Failed to play \`${sanitizeBackticks(path.basename(filePath))}\`.`,
				});
			}

			await interaction.editReply(`Playing: \`${sanitizeBackticks(path.basename(filePath))}\``);
		}
		catch (error) {
			captureException(error);
			console.error('[play.js] Error executing play command:', error);
			const errorPayload = { content: 'There was an error trying to play that audio.' };
			if (interaction.deferred || interaction.replied) {
				await interaction.editReply(errorPayload).catch((e) => console.error(e));
			}
			else {
				await interaction.reply({ ...errorPayload, flags: MessageFlags.Ephemeral }).catch((e) => console.error(e));
			}
		}
	},
};
