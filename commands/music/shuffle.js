const { SlashCommandBuilder, MessageFlags, InteractionContextType } = require('discord.js');
const { updateConfig } = require('../../utils/configManager');
const { checkModPermission, checkVoiceProximity } = require('../../utils/permissions');
const { captureException } = require('../../utils/sentry');

module.exports = {
	data: new SlashCommandBuilder()
		.setName('shuffle')
		.setDescription('Toggle shuffle setting or shuffle current queue')
		.setContexts(InteractionContextType.Guild)
		.addBooleanOption((option) =>
			option
				.setName('enable')
				.setDescription('Enable or disable shuffle for the server')
				.setRequired(false),
		),
	async execute(interaction) {
		if (!interaction.guild) {
			return interaction.reply({
				content: 'This command can only be used in a server.',
				flags: MessageFlags.Ephemeral,
			});
		}

		const enable = interaction.options.getBoolean('enable');
		const guildId = interaction.guild.id;

		if (enable !== null) {
			if (!(await checkModPermission(interaction))) {
				return interaction.reply({
					content: 'You do not have permission to modify server settings.',
					flags: MessageFlags.Ephemeral,
				});
			}

			try {
				await updateConfig((draft) => {
					if (!draft[guildId]) {
						draft[guildId] = { settings: {} };
					}
					if (!draft[guildId].settings) {
						draft[guildId].settings = {};
					}
					draft[guildId].settings.shuffle = enable;
				});

				return interaction.reply(`Shuffle setting has been set to: \`${enable}\``);
			}
			catch (e) {
				captureException(e);
				console.error('[shuffle.js] Error saving settings:', e);
				const payload = {
					content: 'There was an error saving the settings.',
					flags: MessageFlags.Ephemeral,
				};
				if (interaction.replied || interaction.deferred) {
					return interaction.followUp(payload).catch((err) => console.error(err));
				}
				return interaction.reply(payload).catch((err) => console.error(err));
			}
		}
		else {
			const proximity = checkVoiceProximity(interaction);
			if (!proximity.allowed) {
				return interaction.reply({
					content: proximity.message,
					flags: MessageFlags.Ephemeral,
				});
			}

			const queue =
				interaction.client.musicQueues?.get(guildId) ||
				interaction.client.musicQueue?.get(guildId);
			if (!queue || !queue.songs || queue.songs.length === 0) {
				return interaction.reply({
					content: 'No music queue found to shuffle.',
					flags: MessageFlags.Ephemeral,
				});
			}

			if (typeof queue.shuffle === 'function') {
				queue.shuffle();
			}
			else {
				const currentSong = queue.songs[queue.index];
				const songsToShuffle = queue.songs.filter((_, idx) => idx !== queue.index);

				for (let i = songsToShuffle.length - 1; i > 0; i--) {
					const j = Math.floor(Math.random() * (i + 1));
					[songsToShuffle[i], songsToShuffle[j]] = [
						songsToShuffle[j],
						songsToShuffle[i],
					];
				}

				queue.songs = currentSong !== undefined ? [currentSong, ...songsToShuffle] : songsToShuffle;
				queue.index = 0;
			}

			return interaction.reply('🔀 Queue shuffled!');
		}
	},
};
