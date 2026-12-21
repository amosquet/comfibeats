const { SlashCommandBuilder, MessageFlags, InteractionContextType } = require('discord.js');
const fs = require('node:fs');
const path = require('node:path');
const { captureException } = require('../../utils/sentry');
const { checkBotOwner } = require('../../utils/permissions');

/**
 * Fallback lookup that locates a command file across subdirectories by matching data.name.
 * @param {string} commandName
 * @returns {string|null}
 */
function findCommandPath(commandName) {
	const foldersPath = path.resolve(__dirname, '..');
	try {
		const folders = fs.readdirSync(foldersPath);
		for (const folder of folders) {
			const subPath = path.join(foldersPath, folder);
			if (!fs.statSync(subPath).isDirectory()) continue;
			const files = fs.readdirSync(subPath).filter((file) => file.endsWith('.js'));
			for (const file of files) {
				const candidate = path.join(subPath, file);
				try {
					const mod = require(candidate);
					if (mod?.data?.name === commandName) {
						return candidate;
					}
				}
				catch {
					// Ignore broken unrelated command files while scanning
				}
			}
		}
	}
	catch (err) {
		console.error('[reload.js] Error finding command path:', err);
	}
	return null;
}

module.exports = {
	data: new SlashCommandBuilder()
		.setName('reload')
		.setDescription('Reloads a command (Owner only).')
		.setContexts(InteractionContextType.Guild)
		.addStringOption((option) =>
			option
				.setName('command')
				.setDescription('The command to reload.')
				.setRequired(true),
		),
	async execute(interaction) {
		if (!(await checkBotOwner(interaction))) {
			return interaction.reply({
				content: 'You do not have permission to use this command.',
				flags: MessageFlags.Ephemeral,
			});
		}

		const commandName = interaction.options
			.getString('command', true)
			.toLowerCase();
		const command = interaction.client.commands.get(commandName);

		if (!command) {
			return interaction.reply({
				content: `There is no command with name \`${commandName}\`!`,
				flags: MessageFlags.Ephemeral,
			});
		}

		const targetPath = command.filePath || findCommandPath(command.data.name);
		if (!targetPath || !fs.existsSync(targetPath)) {
			return interaction.reply({
				content: `Could not locate file for command \`${command.data.name}\`.`,
				flags: MessageFlags.Ephemeral,
			});
		}

		try {
			const resolvedPath = require.resolve(targetPath);
			delete require.cache[resolvedPath];
			const newCommand = require(resolvedPath);

			if (!newCommand.data || !newCommand.execute) {
				throw new Error(`Command at ${targetPath} is missing a required "data" or "execute" property.`);
			}

			newCommand.filePath = targetPath;
			interaction.client.commands.set(newCommand.data.name, newCommand);
			await interaction.reply({
				content: `Command \`${newCommand.data.name}\` was reloaded!`,
				flags: MessageFlags.Ephemeral,
			});
		}
		catch (error) {
			captureException(error);
			console.error(`[reload.js] Error while reloading command \`${command.data.name}\`:`, error);
			const payload = {
				content: `❌ Failed to reload command \`${command.data.name}\`. Check server logs for details.`,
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
