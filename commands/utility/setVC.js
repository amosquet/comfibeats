const { SlashCommandBuilder, MessageFlags, InteractionContextType } = require('discord.js');
const { updateConfig } = require('../../utils/configManager');
const { captureException } = require('../../utils/sentry');
const { checkModPermission } = require('../../utils/permissions');
const { validateVoiceChannel } = require('../../utils/validation');

module.exports = {
	data: new SlashCommandBuilder()
		.setName('setvc')
		.setDescription('Sets the voice channel for the bot to use')
		.setContexts(InteractionContextType.Guild)
		.addStringOption((option) =>
			option
				.setName('channelid')
				.setDescription('The ID of the voice channel')
				.setMaxLength(20)
				.setRequired(true),
		),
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

		const channelId = interaction.options.getString('channelid', true);
		const vcCheck = validateVoiceChannel(interaction.guild, channelId, interaction.member);
		if (!vcCheck.valid) {
			return interaction.reply({
				content: vcCheck.error,
				flags: MessageFlags.Ephemeral,
			});
		}

		const guildId = interaction.guild.id;

		try {
			await updateConfig((draft) => {
				if (!draft[guildId]) {
					draft[guildId] = { settings: {} };
				}
				if (!draft[guildId].settings) {
					draft[guildId].settings = {};
				}
				draft[guildId].settings.vcId = channelId;
			});

			await interaction.reply(`Voice channel set to <#${vcCheck.channel.id}> (\`${vcCheck.channel.id}\`)`);
		}
		catch (err) {
			captureException(err);
			console.error('[setVC.js] Error saving config:', err);
			const payload = {
				content: 'Failed to save settings.',
				flags: MessageFlags.Ephemeral,
			};
			if (interaction.replied || interaction.deferred) {
				await interaction.followUp(payload).catch((e) => console.error(e));
			}
			else {
				await interaction.reply(payload).catch((e) => console.error(e));
			}
		}
	},
};
