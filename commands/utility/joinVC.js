const { SlashCommandBuilder, MessageFlags, InteractionContextType } = require('discord.js');
const { joinVoiceChannel } = require('@discordjs/voice');
const { getConfig } = require('../../utils/configManager');
const { captureException } = require('../../utils/sentry');
const { checkModPermission } = require('../../utils/permissions');
const { validateVoiceChannel } = require('../../utils/validation');
const { attachSafeVoiceListeners } = require('../../utils/voice');
const { clearGuildManuallyStopped } = require('../../utils/autoJoin');

module.exports = {
	data: new SlashCommandBuilder()
		.setName('joinvc')
		.setDescription(
			'Joins specified vc channel. Joins vc specified in config if none is provided.',
		)
		.setContexts(InteractionContextType.Guild)
		.addStringOption((option) =>
			option
				.setName('channelid')
				.setDescription('The ID of the voice channel')
				.setMaxLength(20)
				.setRequired(false),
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

		let channelId = interaction.options.getString('channelid');
		if (!channelId) {
			try {
				const config = await getConfig();
				channelId = config[interaction.guild.id]?.settings?.vcId;
			}
			catch (err) {
				captureException(err);
				console.error('[joinVC.js] Error fetching config:', err);
			}
		}

		if (!channelId) {
			return interaction.reply({
				content: 'No channel ID provided and no default voice channel set. Use `/setvc` to set one.',
				flags: MessageFlags.Ephemeral,
			});
		}

		const vcCheck = validateVoiceChannel(interaction.guild, channelId, interaction.member);
		if (!vcCheck.valid) {
			return interaction.reply({
				content: vcCheck.error,
				flags: MessageFlags.Ephemeral,
			});
		}

		try {
			clearGuildManuallyStopped(interaction.client, interaction.guild.id);
			const connection = joinVoiceChannel({
				channelId: vcCheck.channel.id,
				guildId: interaction.guild.id,
				adapterCreator: interaction.guild.voiceAdapterCreator,
			});
			attachSafeVoiceListeners(connection, interaction.guild.id);

			await interaction.reply(`Joining voice channel <#${vcCheck.channel.id}>`);
		}
		catch (err) {
			captureException(err);
			console.error('[joinVC.js] Error joining voice channel:', err);
			const payload = {
				content: `There was an error joining voice channel <#${vcCheck.channel.id}>.`,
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
