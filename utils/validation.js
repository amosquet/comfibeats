const fs = require('node:fs');
const path = require('node:path');
const { PermissionsBitField } = require('discord.js');

const SUPPORTED_AUDIO_EXTENSIONS = ['.mp3', '.wav', '.flac', '.ogg', '.m4a', '.aac', '.opus'];
const MAX_UPLOAD_FILE_SIZE = 50 * 1024 * 1024;
const DISCORD_CDN_HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net']);
const SNOWFLAKE_REGEX = /^\d{17,20}$/;
const BITRATE_REGEX = /^\d{2,4}k$/i;

/**
 * Checks whether a targetPath is strictly inside a baseDir.
 * Allows files starting with ".." (e.g. "..track.mp3") while rejecting ".." and "../".
 */
function isPathInside(baseDir, targetPath) {
	const rel = path.relative(baseDir, targetPath);
	return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Checks whether targetPath is equal to or strictly inside baseDir.
 */
function isPathSameOrInside(baseDir, targetPath) {
	const rel = path.relative(baseDir, targetPath);
	return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Resolves an existing playlist filename safely within playlistsDir (no traversal or symlink escape).
 */
function resolvePlaylistFile(rawName, playlistsDir) {
	if (!rawName || typeof rawName !== 'string' || rawName.includes('\0')) {
		return { valid: false, error: 'Invalid playlist name specified.' };
	}

	const trimmed = rawName.trim();
	if (!trimmed) {
		return { valid: false, error: 'Invalid playlist name specified.' };
	}

	const withExt = trimmed.toLowerCase().endsWith('.json') ? trimmed : `${trimmed}.json`;
	const sanitizedName = path.basename(withExt);
	if (!sanitizedName || sanitizedName === '.json' || sanitizedName === '.' || sanitizedName === '..') {
		return { valid: false, error: 'Invalid playlist name specified.' };
	}

	const resolvedDir = path.resolve(playlistsDir);
	const playlistPath = path.resolve(resolvedDir, sanitizedName);
	if (!isPathInside(resolvedDir, playlistPath)) {
		return { valid: false, error: 'Invalid playlist name specified.' };
	}

	if (fs.existsSync(playlistPath) && fs.existsSync(resolvedDir)) {
		try {
			const realDir = fs.realpathSync(resolvedDir);
			const realTarget = fs.realpathSync(playlistPath);
			if (!isPathInside(realDir, realTarget)) {
				return { valid: false, error: 'Invalid playlist path specified.' };
			}
		}
		catch {
			return { valid: false, error: 'Invalid playlist path specified.' };
		}
	}

	return { valid: true, path: playlistPath, name: sanitizedName };
}

/**
 * Validates and sanitizes a new playlist name for creation (strips trailing .json first).
 */
function validateNewPlaylistName(rawName, playlistsDir) {
	if (!rawName || typeof rawName !== 'string' || rawName.includes('\0')) {
		return { valid: false, error: 'Invalid playlist name specified.' };
	}

	const withoutExt = rawName.trim().replace(/\.json$/i, '');
	const safePlaylistName = path.basename(withoutExt).replace(/[^a-zA-Z0-9_-]/g, '');
	if (!safePlaylistName) {
		return { valid: false, error: 'Invalid playlist name specified.' };
	}

	const resolvedDir = path.resolve(playlistsDir);
	const playlistPath = path.resolve(resolvedDir, `${safePlaylistName}.json`);
	if (!isPathInside(resolvedDir, playlistPath)) {
		return { valid: false, error: 'Invalid playlist path.' };
	}

	return {
		valid: true,
		safePlaylistName,
		name: `${safePlaylistName}.json`,
		playlistPath,
	};
}

/**
 * Validates a subfolder path strictly inside audioDir (blocking traversal and symlink escape).
 */
function validateAudioFolder(rawFolder, audioDir) {
	const baseAudioPath = path.resolve(audioDir);
	if (!rawFolder) {
		return { valid: true, audioPath: baseAudioPath };
	}

	if (typeof rawFolder !== 'string' || rawFolder.includes('\0')) {
		return { valid: false, error: 'Invalid folder path specified.' };
	}

	const audioPath = path.resolve(baseAudioPath, rawFolder);
	if (!isPathSameOrInside(baseAudioPath, audioPath)) {
		return { valid: false, error: 'Invalid folder path specified.' };
	}

	if (fs.existsSync(audioPath) && fs.existsSync(baseAudioPath)) {
		try {
			const realBase = fs.realpathSync(baseAudioPath);
			const realTarget = fs.realpathSync(audioPath);
			if (!isPathSameOrInside(realBase, realTarget)) {
				return { valid: false, error: 'Invalid folder path specified.' };
			}
		}
		catch {
			return { valid: false, error: 'Invalid folder path specified.' };
		}
	}

	return { valid: true, audioPath };
}

/**
 * Validates and sanitizes an uploaded audio attachment strictly inside audio/<userId>.
 */
function validateUploadAttachment(filename, size, userId, audioDir) {
	if (!filename || typeof filename !== 'string' || filename.includes('\0')) {
		return { valid: false, error: 'Invalid file name.' };
	}

	if (!userId || typeof userId !== 'string' || !SNOWFLAKE_REGEX.test(userId) && !/^[a-zA-Z0-9_-]+$/.test(userId)) {
		return { valid: false, error: 'Invalid user directory identifier.' };
	}

	const ext = path.extname(filename).toLowerCase();
	if (!SUPPORTED_AUDIO_EXTENSIONS.includes(ext)) {
		return {
			valid: false,
			error: `Unsupported file type. Supported types are ${SUPPORTED_AUDIO_EXTENSIONS.join(', ')}`,
		};
	}

	if (typeof size !== 'number' || !Number.isFinite(size) || size < 0 || size > MAX_UPLOAD_FILE_SIZE) {
		return { valid: false, error: 'File exceeds the 50MB limit.' };
	}

	const resolvedAudioDir = path.resolve(audioDir);
	const userDir = path.resolve(resolvedAudioDir, userId);
	if (!isPathInside(resolvedAudioDir, userDir)) {
		return { valid: false, error: 'Invalid upload destination.' };
	}

	const baseName = path.basename(filename, ext).replace(/[^a-zA-Z0-9_\-\s]/g, '').trim().slice(0, 120) || 'upload';
	const finalFilename = `${baseName}${ext}`;
	const destPath = path.resolve(userDir, finalFilename);

	if (!isPathInside(userDir, destPath)) {
		return { valid: false, error: 'Invalid file name (path traversal detected).' };
	}

	return { valid: true, ext, baseName, userDir, destPath, finalFilename };
}

/**
 * Ensures attachment download URLs come strictly from Discord's HTTPS CDN.
 */
function validateDiscordCdnUrl(urlString) {
	try {
		const parsed = new URL(urlString);
		if (parsed.protocol !== 'https:') return false;
		return DISCORD_CDN_HOSTS.has(parsed.hostname.toLowerCase());
	}
	catch {
		return false;
	}
}

/**
 * Performs lightweight magic-byte header verification on uploaded audio buffers.
 */
function isValidAudioBuffer(buffer, ext) {
	if (!buffer || buffer.length < 4) return false;
	const normalizedExt = String(ext || '').toLowerCase();

	switch (normalizedExt) {
	case '.wav':
		return (
			buffer.length >= 12 &&
			buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
			buffer.subarray(8, 12).toString('ascii') === 'WAVE'
		);
	case '.flac':
		return buffer.subarray(0, 4).toString('ascii') === 'fLaC';
	case '.ogg':
	case '.opus':
		return buffer.subarray(0, 4).toString('ascii') === 'OggS';
	case '.m4a':
		return buffer.length >= 8 && buffer.subarray(4, 8).toString('ascii') === 'ftyp';
	case '.mp3':
		if (buffer.subarray(0, 3).toString('ascii') === 'ID3') return true;
		return buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0;
	case '.aac':
		if (buffer.subarray(0, 4).toString('ascii') === 'ADIF') return true;
		return buffer[0] === 0xff && (buffer[1] & 0xf0) === 0xf0;
	default:
		return false;
	}
}

/**
 * Validates FFmpeg bitrate strings (e.g. "128k", "96k").
 */
function validateBitrate(bitrate) {
	return typeof bitrate === 'string' && BITRATE_REGEX.test(bitrate);
}

/**
 * Neutralizes backticks and mention-breaking sequences for safe inline code echoing.
 */
function sanitizeBackticks(value) {
	return String(value ?? '').replace(/`/g, '\'').replace(/\r|\n/g, ' ');
}

/**
 * Validates that a channelId refers to a voice-based channel inside the guild
 * that both the bot (and optionally the invoking member) can access.
 */
function validateVoiceChannel(guild, channelId, member = null) {
	if (!guild || typeof channelId !== 'string' || !SNOWFLAKE_REGEX.test(channelId)) {
		return { valid: false, error: 'Invalid voice channel ID provided.' };
	}

	const channel = guild.channels?.cache?.get(channelId);
	if (!channel || typeof channel.isVoiceBased !== 'function' || !channel.isVoiceBased()) {
		return { valid: false, error: 'The specified channel is not a valid voice channel in this server.' };
	}

	if (member && typeof channel.permissionsFor === 'function') {
		const memberPerms = channel.permissionsFor(member);
		if (
			memberPerms &&
			(!memberPerms.has(PermissionsBitField.Flags.ViewChannel) ||
				!memberPerms.has(PermissionsBitField.Flags.Connect))
		) {
			return { valid: false, error: 'You do not have permission to view or join that voice channel.' };
		}
	}

	const botMember = guild.members?.me;
	if (botMember && typeof channel.permissionsFor === 'function') {
		const botPerms = channel.permissionsFor(botMember);
		if (
			botPerms &&
			(!botPerms.has(PermissionsBitField.Flags.ViewChannel) ||
				!botPerms.has(PermissionsBitField.Flags.Connect))
		) {
			return { valid: false, error: 'I do not have permission to view or connect to that voice channel.' };
		}
	}

	return { valid: true, channel };
}

module.exports = {
	SUPPORTED_AUDIO_EXTENSIONS,
	MAX_UPLOAD_FILE_SIZE,
	DISCORD_CDN_HOSTS,
	SNOWFLAKE_REGEX,
	isPathInside,
	isPathSameOrInside,
	resolvePlaylistFile,
	validateNewPlaylistName,
	validateAudioFolder,
	validateUploadAttachment,
	validateDiscordCdnUrl,
	isValidAudioBuffer,
	validateBitrate,
	sanitizeBackticks,
	validateVoiceChannel,
};
