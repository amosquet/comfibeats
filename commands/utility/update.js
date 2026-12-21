const path = require('node:path');
const { execFile } = require('node:child_process');
const { SlashCommandBuilder, MessageFlags, InteractionContextType } = require('discord.js');
const { captureException } = require('../../utils/sentry');
const { checkBotOwner } = require('../../utils/permissions');

let isUpdating = false;
const UPDATE_TIMEOUT_MS = 120 * 1000;

module.exports = {
	data: new SlashCommandBuilder()
		.setName('update')
		.setDescription('Pulls the latest changes and updates the bot (Owner only).')
		.setContexts(InteractionContextType.Guild),
	async execute(interaction) {
		if (!(await checkBotOwner(interaction))) {
			return interaction.reply({
				content: 'You do not have permission to run this command.',
				flags: MessageFlags.Ephemeral,
			});
		}

		if (isUpdating) {
			return interaction.reply({
				content: 'An update is already in progress. Please wait for it to complete.',
				flags: MessageFlags.Ephemeral,
			});
		}

		isUpdating = true;
		const scriptPath = path.resolve(__dirname, '../../update_comfibeats.sh');

		await interaction.reply('🔄 Pulling updates and restarting...');

		execFile('bash', [scriptPath], { timeout: UPDATE_TIMEOUT_MS }, (error, stdout, stderr) => {
			isUpdating = false;
			if (error) {
				captureException(error);
				console.error(`[update.js] Error during update: ${error.message}`);
				interaction.followUp({
					content: '❌ Update failed. Check server logs for details (updates may require running `sudo ./update_comfibeats.sh` directly when sandboxed).',
					flags: MessageFlags.Ephemeral,
				}).catch(console.error);
				return;
			}
			if (stderr) {
				console.error(`[update.js] Update stderr: ${stderr}`);
			}
			console.log(`[update.js] Update stdout: ${stdout}`);
		});
	},
};
