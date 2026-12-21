const { SlashCommandBuilder, MessageFlags, InteractionContextType } = require('discord.js');
const { getConfig, updateConfig } = require('../../utils/configManager');
const { checkModPermission } = require('../../utils/permissions');
const { validateVoiceChannel } = require('../../utils/validation');
const { captureException } = require('../../utils/sentry');

const MAX_JSON_OUTPUT_LEN = 1900;

module.exports = {
	data: new SlashCommandBuilder()
		.setName('settings')
		.setDescription('View or change bot settings for this server.')
		.setContexts(InteractionContextType.Guild)
		.addStringOption((option) =>
			option
				.setName('defaultplaylist')
				.setDescription('String: the default playlist to autoplay.')
				.setMaxLength(100)
				.setRequired(false),
		)
		.addBooleanOption((option) =>
			option
				.setName('shuffle')
				.setDescription('boolean: whether to shuffle the playlist.')
				.setRequired(false),
		)
		.addBooleanOption((option) =>
			option
				.setName('repeat')
				.setDescription('boolean: whether to repeat the playlist.')
				.setRequired(false),
		)
		.addBooleanOption((option) =>
			option
				.setName('autovc')
				.setDescription('boolean: whether to automatically join vc.')
				.setRequired(false),
		)
		.addBooleanOption((option) =>
			option
				.setName('autoplay')
				.setDescription(
					'boolean: whether to automatically play playlist after joining vc.',
				)
				.setRequired(false),
		)
		.addStringOption((option) =>
			option
				.setName('vcid')
				.setDescription('String: the default voice channel ID.')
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

		const guildId = interaction.guild.id;

		const isTryingToChange =
			interaction.options.getString('defaultplaylist') !== null ||
			interaction.options.getBoolean('shuffle') !== null ||
			interaction.options.getBoolean('repeat') !== null ||
			interaction.options.getBoolean('autovc') !== null ||
			interaction.options.getBoolean('autoplay') !== null ||
			interaction.options.getString('vcid') !== null;

		if (isTryingToChange) {
			if (!(await checkModPermission(interaction))) {
				return interaction.reply({
					content: 'You do not have permission to change bot settings. You need the designated Mod Role or Administrator permissions.',
					flags: MessageFlags.Ephemeral,
				});
			}
		}

		const requestedVcId = interaction.options.getString('vcid');
		if (requestedVcId !== null) {
			const vcCheck = validateVoiceChannel(interaction.guild, requestedVcId, interaction.member);
			if (!vcCheck.valid) {
				return interaction.reply({
					content: vcCheck.error,
					flags: MessageFlags.Ephemeral,
				});
			}
		}

		const newSettings = {
			defaultPlaylist: interaction.options.getString('defaultplaylist'),
			shuffle: interaction.options.getBoolean('shuffle'),
			repeat: interaction.options.getBoolean('repeat'),
			autoVC: interaction.options.getBoolean('autovc'),
			autoPlay: interaction.options.getBoolean('autoplay'),
			vcId: requestedVcId,
		};

		const changed = Object.values(newSettings).some((value) => value !== null);

		try {
			if (changed) {
				await updateConfig((draft) => {
					if (!draft[guildId]) {
						draft[guildId] = { settings: {} };
					}
					if (!draft[guildId].settings) {
						draft[guildId].settings = {};
					}
					for (const [key, value] of Object.entries(newSettings)) {
						if (value !== null) {
							draft[guildId].settings[key] = value;
						}
					}
				});
			}

			const config = await getConfig();
			const currentSettings = config[guildId]?.settings || {};
			let settingsJson = JSON.stringify(currentSettings, null, 2).replace(/```/g, '\'\'\'');
			if (settingsJson.length > MAX_JSON_OUTPUT_LEN) {
				settingsJson = settingsJson.slice(0, MAX_JSON_OUTPUT_LEN - 3) + '...';
			}
			const responseMessage = changed
				? `Server settings updated:\n\`\`\`json\n${settingsJson}\n\`\`\``
				: `Current server settings:\n\`\`\`json\n${settingsJson}\n\`\`\``;

			await interaction.reply(responseMessage);
		}
		catch (err) {
			captureException(err);
			console.error('[settings.js] Error handling settings:', err);
			const payload = {
				content: 'Error handling settings.',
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
