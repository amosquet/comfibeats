const { Events, MessageFlags } = require('discord.js');
const { captureException } = require('../utils/sentry');

module.exports = {
	name: Events.InteractionCreate,
	async execute(interaction) {
		if (!interaction.isChatInputCommand()) return;

		const command = interaction.client.commands.get(interaction.commandName);

		if (!command) {
			console.error(
				`No command matching ${interaction.commandName} was found.`,
			);
			return;
		}

		if (command.cooldown && interaction.user) {
			if (!interaction.client.cooldowns) {
				interaction.client.cooldowns = new Map();
			}
			const cooldowns = interaction.client.cooldowns;
			if (!cooldowns.has(command.data.name)) {
				cooldowns.set(command.data.name, new Map());
			}

			const now = Date.now();
			const timestamps = cooldowns.get(command.data.name);
			const cooldownAmount = command.cooldown * 1000;

			if (timestamps.has(interaction.user.id)) {
				const expirationTime = timestamps.get(interaction.user.id) + cooldownAmount;
				if (now < expirationTime) {
					const expiredTimestamp = Math.round(expirationTime / 1000);
					await interaction.reply({
						content: `Please wait, you are on a cooldown for \`${command.data.name}\`. You can use it again <t:${expiredTimestamp}:R>.`,
						flags: MessageFlags.Ephemeral,
					}).catch((err) => console.error('[interactionCreate.js] Cooldown reply failed:', err));
					return;
				}
			}

			timestamps.set(interaction.user.id, now);
			setTimeout(() => timestamps.delete(interaction.user.id), cooldownAmount);
		}

		try {
			await command.execute(interaction);
		}
		catch (error) {
			captureException(error);
			console.error(error);
			const payload = {
				content: 'There was an error while executing this command!',
				flags: MessageFlags.Ephemeral,
			};
			try {
				if (interaction.replied || interaction.deferred) {
					await interaction.followUp(payload);
				}
				else {
					await interaction.reply(payload);
				}
			}
			catch (replyError) {
				console.error('[interactionCreate.js] Failed to send error response:', replyError);
			}
		}
	},
};
