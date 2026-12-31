const { SlashCommandBuilder, MessageFlags, InteractionContextType } = require('discord.js');
const { getVoiceConnection, VoiceConnectionStatus } = require('@discordjs/voice');
const { checkVoiceProximity } = require('../../utils/permissions');
const { markGuildManuallyStopped } = require('../../utils/autoJoin');

module.exports = {
	data: new SlashCommandBuilder()
		.setName('stop')
		.setDescription('Stops the music and leaves the voice channel')
		.setContexts(InteractionContextType.Guild),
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

		const guildId = interaction.guild.id;
		const queue =
			interaction.client.musicQueues?.get(guildId) ||
			interaction.client.musicQueue?.get(guildId);
		const existingConnection = getVoiceConnection(guildId);

		if (!existingConnection && !queue) {
			return interaction.reply({
				content: 'I am not in a voice channel!',
				flags: MessageFlags.Ephemeral,
			});
		}

		markGuildManuallyStopped(interaction.client, guildId);

		if (queue) {
			if (typeof queue.destroy === 'function') {
				queue.destroy();
			}
			else {
				if (queue.player) {
					queue.player.removeAllListeners();
					queue.player.stop(true);
				}
				interaction.client.musicQueues?.delete(guildId);
				interaction.client.musicQueue?.delete(guildId);
			}
		}

		// Re-fetch after queue.destroy() to avoid double-destroying the same VoiceConnection
		const remainingConnection = getVoiceConnection(guildId);
		if (
			remainingConnection &&
			remainingConnection.state?.status !== VoiceConnectionStatus.Destroyed
		) {
			try {
				remainingConnection.destroy();
			}
			catch (err) {
				console.error('[stop.js] Error destroying voice connection:', err);
			}
		}

		await interaction.reply('Stopped playing and left the voice channel.');
	},
};
