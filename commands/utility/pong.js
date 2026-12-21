const { SlashCommandBuilder, MessageFlags, InteractionContextType } = require('discord.js');
const { checkModPermission } = require('../../utils/permissions');

module.exports = {
	cooldown: 5,
	data: new SlashCommandBuilder()
		.setName('pong')
		.setDescription('Replies with Ping!')
		.setContexts(InteractionContextType.Guild),
	async execute(interaction) {
		if (!(await checkModPermission(interaction))) {
			return interaction.reply({
				content: 'You do not have permission to use this command.',
				flags: MessageFlags.Ephemeral,
			});
		}
		await interaction.reply('Ping!');
	},
};
