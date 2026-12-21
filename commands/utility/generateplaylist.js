const { SlashCommandBuilder, MessageFlags, InteractionContextType } = require('discord.js');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { captureException } = require('../../utils/sentry');
const { checkModPermission } = require('../../utils/permissions');
const { getAudioDir } = require('../../utils/fileSearch');
const {
	SUPPORTED_AUDIO_EXTENSIONS,
	validateNewPlaylistName,
	validateAudioFolder,
	sanitizeBackticks,
} = require('../../utils/validation');

module.exports = {
	cooldown: 10,
	data: new SlashCommandBuilder()
		.setName('generateplaylist')
		.setDescription(
			'Generates a playlist containing all audio files in the audio folder',
		)
		.setContexts(InteractionContextType.Guild)
		.addStringOption((option) =>
			option
				.setName('name')
				.setDescription('The name for the playlist file (without .json)')
				.setMaxLength(100)
				.setRequired(true),
		)
		.addStringOption((option) =>
			option
				.setName('folder')
				.setDescription('Optional: subfolder inside audio directory')
				.setMaxLength(200)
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

		const baseAudioPath = getAudioDir();
		const basePlaylistPath = path.resolve(__dirname, '../../playlists');

		const rawPlaylistName = interaction.options.getString('name', true);
		const rawFolder = interaction.options.getString('folder');

		const playlistValidation = validateNewPlaylistName(rawPlaylistName, basePlaylistPath);
		if (!playlistValidation.valid) {
			return interaction.reply({
				content: playlistValidation.error,
				flags: MessageFlags.Ephemeral,
			});
		}

		const folderValidation = validateAudioFolder(rawFolder, baseAudioPath);
		if (!folderValidation.valid) {
			return interaction.reply({
				content: folderValidation.error,
				flags: MessageFlags.Ephemeral,
			});
		}

		const { safePlaylistName, playlistPath } = playlistValidation;
		const { audioPath } = folderValidation;

		if (!existsSync(audioPath)) {
			return interaction.reply({
				content: 'The specified audio folder does not exist!',
				flags: MessageFlags.Ephemeral,
			});
		}

		if (existsSync(playlistPath)) {
			return interaction.reply({
				content: `Playlist \`${safePlaylistName}.json\` already exists!`,
				flags: MessageFlags.Ephemeral,
			});
		}

		let tempPath = null;
		try {
			await interaction.deferReply();
			const audioFiles = [];

			const scanDirectory = async (dir) => {
				const items = await fs.readdir(dir, { withFileTypes: true });

				for (const item of items) {
					if (item.isSymbolicLink()) continue;
					const fullPath = path.join(dir, item.name);

					if (item.isDirectory()) {
						await scanDirectory(fullPath);
					}
					else if (item.isFile()) {
						const ext = path.extname(item.name).toLowerCase();
						if (SUPPORTED_AUDIO_EXTENSIONS.includes(ext)) {
							const relativePath = path.relative(baseAudioPath, fullPath);
							audioFiles.push(relativePath);
						}
					}
				}
			};

			await scanDirectory(audioPath);

			if (audioFiles.length === 0) {
				return interaction.editReply(
					'No audio files found in the specified folder!',
				);
			}

			await fs.mkdir(basePlaylistPath, { recursive: true });

			tempPath = `${playlistPath}.${Date.now()}.${Math.random().toString(36).substring(2)}.tmp`;
			await fs.writeFile(tempPath, JSON.stringify(audioFiles, null, 4), 'utf8');
			await fs.rename(tempPath, playlistPath);
			tempPath = null;

			await interaction.editReply(
				`Created playlist \`${safePlaylistName}.json\` with ${audioFiles.length} audio files${
					rawFolder ? ` from \`${sanitizeBackticks(rawFolder)}\`` : ''
				}.`,
			);
		}
		catch (error) {
			if (tempPath) {
				try {
					await fs.unlink(tempPath);
				}
				catch {
					// Ignore temp file cleanup error
				}
			}
			captureException(error);
			console.error('[generateplaylist.js] Error generating playlist:', error);
			if (interaction.deferred || interaction.replied) {
				await interaction.editReply('There was an error generating the playlist.').catch((e) => console.error(e));
			}
			else {
				await interaction.reply({
					content: 'There was an error generating the playlist.',
					flags: MessageFlags.Ephemeral,
				}).catch((e) => console.error(e));
			}
		}
	},
};
