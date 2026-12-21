const { SlashCommandBuilder, MessageFlags, InteractionContextType } = require('discord.js');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { captureException } = require('../../utils/sentry');
const { checkModPermission } = require('../../utils/permissions');
const { getAudioDir } = require('../../utils/fileSearch');
const {
	MAX_UPLOAD_FILE_SIZE,
	validateUploadAttachment,
	validateDiscordCdnUrl,
	isValidAudioBuffer,
	sanitizeBackticks,
} = require('../../utils/validation');

const FETCH_TIMEOUT_MS = 30 * 1000;
const MAX_DISCORD_MESSAGE_LEN = 2000;

let autoPlaylistWriteQueue = Promise.resolve();

async function downloadAttachmentWithLimit(url, maxBytes) {
	const response = await fetch(url, {
		redirect: 'error',
		signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
	});
	if (!response.ok) {
		throw new Error(`Failed to fetch attachment from CDN: ${response.status} ${response.statusText}`);
	}

	const contentLengthHeader = response.headers.get('content-length');
	if (contentLengthHeader) {
		const contentLength = Number(contentLengthHeader);
		if (Number.isFinite(contentLength) && contentLength > maxBytes) {
			throw new Error('Downloaded file exceeds the 50MB limit.');
		}
	}

	if (!response.body || typeof response.body.getReader !== 'function') {
		const buf = Buffer.from(await response.arrayBuffer());
		if (buf.length > maxBytes) {
			throw new Error('Downloaded file exceeds the 50MB limit.');
		}
		return buf;
	}

	const reader = response.body.getReader();
	const chunks = [];
	let totalBytes = 0;

	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		totalBytes += value.byteLength;
		if (totalBytes > maxBytes) {
			await reader.cancel().catch(() => {
				// Ignore stream cancel errors
			});
			throw new Error('Downloaded file exceeds the 50MB limit.');
		}
		chunks.push(Buffer.from(value));
	}

	return Buffer.concat(chunks, totalBytes);
}

async function writeFileExclusively(userDir, baseName, ext, buffer) {
	let counter = 0;
	while (counter < 1000) {
		const candidate = counter === 0 ? `${baseName}${ext}` : `${baseName}(${counter})${ext}`;
		const destPath = path.resolve(userDir, candidate);
		try {
			const handle = await fs.open(destPath, 'wx');
			try {
				await handle.writeFile(buffer);
			}
			finally {
				await handle.close();
			}
			return candidate;
		}
		catch (err) {
			if (err && err.code === 'EEXIST') {
				counter++;
				continue;
			}
			throw err;
		}
	}
	throw new Error('Could not find available filename for upload.');
}

async function appendToAutoPlaylist(relativePaths) {
	const task = (async () => {
		await autoPlaylistWriteQueue.catch(() => {
			// Absorb previous write rejection so queue is never poisoned
		});

		const playlistDir = path.resolve(__dirname, '../../playlists');
		await fs.mkdir(playlistDir, { recursive: true });
		const playlistPath = path.resolve(playlistDir, 'autoplaylist.json');

		let playlistData = [];
		if (existsSync(playlistPath)) {
			const rawData = await fs.readFile(playlistPath, 'utf8');
			const parsed = JSON.parse(rawData);
			if (!Array.isArray(parsed)) {
				throw new Error('autoplaylist.json is not a valid JSON array.');
			}
			playlistData = parsed;
		}

		playlistData.push(...relativePaths);

		const tempPath = `${playlistPath}.${Date.now()}.${Math.random().toString(36).substring(2)}.tmp`;
		try {
			await fs.writeFile(tempPath, JSON.stringify(playlistData, null, 4), 'utf8');
			await fs.rename(tempPath, playlistPath);
		}
		catch (err) {
			try {
				await fs.unlink(tempPath);
			}
			catch {
				// Ignore missing temp file cleanup error
			}
			throw err;
		}
	})();

	autoPlaylistWriteQueue = task;
	return task;
}

module.exports = {
	cooldown: 10,
	data: new SlashCommandBuilder()
		.setName('upload')
		.setDescription('Upload audio files to the bot\'s library (Moderators only)')
		.setContexts(InteractionContextType.Guild)
		.addAttachmentOption((option) =>
			option.setName('file1').setDescription('The first audio file to upload').setRequired(true),
		)
		.addAttachmentOption((option) =>
			option.setName('file2').setDescription('Optional second audio file').setRequired(false),
		)
		.addAttachmentOption((option) =>
			option.setName('file3').setDescription('Optional third audio file').setRequired(false),
		)
		.addAttachmentOption((option) =>
			option.setName('file4').setDescription('Optional fourth audio file').setRequired(false),
		)
		.addAttachmentOption((option) =>
			option.setName('file5').setDescription('Optional fifth audio file').setRequired(false),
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
				content: 'You do not have the required permissions to use this command.',
				flags: MessageFlags.Ephemeral,
			});
		}

		await interaction.deferReply();

		const attachments = [];
		for (let i = 1; i <= 5; i++) {
			const attachment = interaction.options.getAttachment(`file${i}`);
			if (attachment) {
				attachments.push(attachment);
			}
		}

		const successfulUploads = [];
		const relativePathsForAutoplaylist = [];
		const errors = [];

		const audioDir = getAudioDir();

		for (const attachment of attachments) {
			const safeAttachmentName = sanitizeBackticks(attachment.name);
			const validation = validateUploadAttachment(
				attachment.name,
				attachment.size,
				interaction.user.id,
				audioDir,
			);

			if (!validation.valid) {
				errors.push(`\`${safeAttachmentName}\` failed: ${validation.error}`);
				continue;
			}

			if (!validateDiscordCdnUrl(attachment.url)) {
				errors.push(`\`${safeAttachmentName}\` failed: Untrusted attachment URL.`);
				continue;
			}

			try {
				await fs.mkdir(validation.userDir, { recursive: true });
				const buffer = await downloadAttachmentWithLimit(attachment.url, MAX_UPLOAD_FILE_SIZE);

				if (!isValidAudioBuffer(buffer, validation.ext)) {
					errors.push(`\`${safeAttachmentName}\` failed: File content does not match a valid \`${validation.ext}\` audio header.`);
					continue;
				}

				const finalFilename = await writeFileExclusively(
					validation.userDir,
					validation.baseName,
					validation.ext,
					buffer,
				);

				successfulUploads.push(finalFilename);
				relativePathsForAutoplaylist.push(`${interaction.user.id}/${finalFilename}`);
			}
			catch (error) {
				captureException(error);
				console.error(`[upload.js] Error processing attachment ${attachment.name}:`, error);
				errors.push(`\`${safeAttachmentName}\` failed: Error while downloading/saving.`);
			}
		}

		if (relativePathsForAutoplaylist.length > 0) {
			try {
				await appendToAutoPlaylist(relativePathsForAutoplaylist);
			}
			catch (error) {
				captureException(error);
				console.error('[upload.js] Error updating autoplaylist.json:', error);
				errors.push('Note: Successfully saved uploaded files, but could not update `autoplaylist.json`.');
			}
		}

		let responseText = '';
		if (successfulUploads.length > 0) {
			responseText += `✅ Successfully uploaded:\n- ${successfulUploads.map((f) => `\`${sanitizeBackticks(f)}\``).join('\n- ')}\n`;
			responseText += '\n*These songs have been added to the library and `autoplaylist.json`.*';
		}

		if (errors.length > 0) {
			responseText += `\n\n❌ Errors:\n- ${errors.join('\n- ')}`;
		}

		if (responseText.trim() === '') {
			responseText = 'No files were processed.';
		}

		if (responseText.length > MAX_DISCORD_MESSAGE_LEN) {
			responseText = responseText.slice(0, MAX_DISCORD_MESSAGE_LEN - 3) + '...';
		}

		await interaction.editReply(responseText);
	},
};
