const { SlashCommandBuilder, MessageFlags, InteractionContextType } = require('discord.js');
const { joinVoiceChannel } = require('@discordjs/voice');
const { updateConfig } = require('../../utils/configManager');
const { captureException } = require('../../utils/sentry');
const { checkModPermission } = require('../../utils/permissions');
const { validateVoiceChannel } = require('../../utils/validation');
const { attachSafeVoiceListeners } = require('../../utils/voice');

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

		let replyMessage = `Auto-join has been turned **${newAutoVC ? 'ON' : 'OFF'}**.`;

		if (newAutoVC) {
			if (targetChannelId) {
				const vcCheck = validateVoiceChannel(interaction.guild, targetChannelId, interaction.member);
				if (!vcCheck.valid) {
					replyMessage += ` Could not auto-join: ${vcCheck.error}`;
				}
				else {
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
			else {
				replyMessage += ' No default voice channel set. Use `/setvc` to set one.';
			}
		}

		await interaction.reply(replyMessage);
	},
};
