const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags, InteractionContextType } = require('discord.js');
const { captureMessage } = require('../../utils/sentry');
const { checkBotOwner } = require('../../utils/permissions');

module.exports = {
	cooldown: 10,
	data: new SlashCommandBuilder()
		.setName('debug-sentry')
		.setDescription('Tests Sentry integration by triggering various events (Owner only)')
		.setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
		.setContexts(InteractionContextType.Guild)
		.addStringOption((option) =>
			option
				.setName('type')
				.setDescription('The type of event to trigger')
				.setRequired(true)
				.addChoices(
					{ name: 'Exception', value: 'exception' },
					{ name: 'Rejection', value: 'rejection' },
					{ name: 'Warning', value: 'warning' },
					{ name: 'Message', value: 'message' },
				),
		),
	async execute(interaction) {
		if (!(await checkBotOwner(interaction))) {
			return interaction.reply({
				content: 'You do not have permission to use this command.',
				flags: MessageFlags.Ephemeral,
			});
		}

		const type = interaction.options.getString('type');

		await interaction.reply({
			content: `Triggering Sentry ${type}...`,
			flags: MessageFlags.Ephemeral,
		});

		switch (type) {
		case 'exception':
			throw new Error('Sentry Debug Exception: This is a test error.');
		case 'rejection':
			Promise.reject(
				new Error('Sentry Debug Rejection: This is a test unhandled rejection.'),
			);
			break;
		case 'warning':
			process.emitWarning(
				'Sentry Debug Warning: This is a test process warning.',
				{
					type: 'SentryDebugTestWarning',
					detail: 'This should be captured by the process warning handler.',
				},
			);
			break;
		case 'message':
			captureMessage('Sentry Debug Message: This is a test message.');
			break;
		}

		await interaction.followUp({
			content: `Sentry ${type} triggered. Please check your Sentry dashboard.`,
			flags: MessageFlags.Ephemeral,
		});
	},
};
