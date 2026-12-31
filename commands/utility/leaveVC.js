const { SlashCommandBuilder, MessageFlags, InteractionContextType } = require('discord.js');
const { getVoiceConnection, VoiceConnectionStatus } = require('@discordjs/voice');
const { checkModPermission } = require('../../utils/permissions');
const { markGuildManuallyStopped } = require('../../utils/autoJoin');

module.exports = {
	data: new SlashCommandBuilder()
		.setName('leavevc')
		.setDescription('Leaves the vc the bot is currently in.')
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
		const queue =
			interaction.client.musicQueues?.get(guildId) ||
			interaction.client.musicQueue?.get(guildId);
		const existingConnection = getVoiceConnection(guildId);
		const channelId = queue?.voiceChannel?.id || existingConnection?.joinConfig?.channelId || null;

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

		const remainingConnection = getVoiceConnection(guildId);
		if (
			remainingConnection &&
			remainingConnection.state?.status !== VoiceConnectionStatus.Destroyed
		) {
			try {
				remainingConnection.destroy();
			}
			catch (err) {
				console.error('[leaveVC.js] Error destroying connection:', err);
			}
		}

		if (channelId) {
			await interaction.reply(`Left voice channel <#${channelId}>.`);
			return;
		}

		if (queue) {
			await interaction.reply('Cleared playback queue and stopped audio.');
			return;
		}

		await interaction.reply({
			content: 'Bot is not currently in a voice channel.',
			flags: MessageFlags.Ephemeral,
		});
	},
};
