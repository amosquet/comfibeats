const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { SUPPORTED_AUDIO_EXTENSIONS, isPathInside } = require('./validation');

function getAudioDir() {
	return process.env.AUDIO_DIR
		? path.resolve(process.env.AUDIO_DIR)
		: path.resolve(__dirname, '../audio');
}

function isSupportedAudioFile(filePath) {
	return SUPPORTED_AUDIO_EXTENSIONS.includes(path.extname(filePath).toLowerCase());
}

function hasUnsafeInput(filename) {
	if (!filename || typeof filename !== 'string' || filename.includes('\0')) return true;
	if (path.isAbsolute(filename)) return true;
	const segments = filename.split(/[/\\]+/);
	return segments.includes('..');
}

/**
 * Searches for an audio file by name in the audio directory and its subdirectories
 * with strict path sandboxing, symlink protection, and audio extension filtering.
 * @param {string} filename The name or relative path of the file to find
 * @returns {string|null} The absolute path to the file, or null if not found
 */
function findAudioFile(filename) {
	if (hasUnsafeInput(filename)) return null;

	const audioDir = getAudioDir();
	if (!fs.existsSync(audioDir)) return null;

	let realAudioDir;
	try {
		realAudioDir = fs.realpathSync(audioDir);
	}
	catch {
		return null;
	}

	const directPath = path.resolve(audioDir, filename);
	if (isPathInside(audioDir, directPath) && isSupportedAudioFile(directPath) && fs.existsSync(directPath)) {
		try {
			const stat = fs.lstatSync(directPath);
			if (stat.isFile() && !stat.isSymbolicLink()) {
				const realTarget = fs.realpathSync(directPath);
				if (isPathInside(realAudioDir, realTarget)) {
					return realTarget;
				}
			}
		}
		catch {
			return null;
		}
	}

	// Only fall back to recursive basename lookup if input is a single safe basename or nested relative path without traversal
	const safeBaseName = path.basename(filename);
	if (!safeBaseName || !isSupportedAudioFile(safeBaseName)) return null;
	return searchRecursive(realAudioDir, realAudioDir, safeBaseName);
}

function searchRecursive(realAudioDir, dir, targetName) {
	let entries;
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	}
	catch {
		return null;
	}

	for (const entry of entries) {
		if (entry.isSymbolicLink()) continue;
		const fullPath = path.join(dir, entry.name);

		if (entry.isDirectory()) {
			const found = searchRecursive(realAudioDir, fullPath, targetName);
			if (found) return found;
		}
		else if (entry.isFile() && entry.name.toLowerCase() === targetName.toLowerCase() && isSupportedAudioFile(entry.name)) {
			if (isPathInside(realAudioDir, fullPath)) {
				return fullPath;
			}
		}
	}
	return null;
}

/**
 * Non-blocking async version of findAudioFile() for use during live voice playback and slash commands.
 */
async function findAudioFileAsync(filename) {
	if (hasUnsafeInput(filename)) return null;

	const audioDir = getAudioDir();
	let realAudioDir;
	try {
		realAudioDir = await fsp.realpath(audioDir);
	}
	catch {
		return null;
	}

	const directPath = path.resolve(audioDir, filename);
	if (isPathInside(audioDir, directPath) && isSupportedAudioFile(directPath)) {
		try {
			const stat = await fsp.lstat(directPath);
			if (stat.isFile() && !stat.isSymbolicLink()) {
				const realTarget = await fsp.realpath(directPath);
				if (isPathInside(realAudioDir, realTarget)) {
					return realTarget;
				}
			}
		}
		catch {
			// Fall through to recursive basename search
		}
	}

	const safeBaseName = path.basename(filename);
	if (!safeBaseName || !isSupportedAudioFile(safeBaseName)) return null;
	return searchRecursiveAsync(realAudioDir, realAudioDir, safeBaseName);
}

async function searchRecursiveAsync(realAudioDir, dir, targetName) {
	let entries;
	try {
		entries = await fsp.readdir(dir, { withFileTypes: true });
	}
	catch {
		return null;
	}

	for (const entry of entries) {
		if (entry.isSymbolicLink()) continue;
		const fullPath = path.join(dir, entry.name);

		if (entry.isDirectory()) {
			const found = await searchRecursiveAsync(realAudioDir, fullPath, targetName);
			if (found) return found;
		}
		else if (entry.isFile() && entry.name.toLowerCase() === targetName.toLowerCase() && isSupportedAudioFile(entry.name)) {
			if (isPathInside(realAudioDir, fullPath)) {
				return fullPath;
			}
		}
	}
	return null;
}

/**
 * Recursively collects relative paths of all supported audio files inside audioDir (ignoring symlinks).
 */
async function scanAudioFilesAsync(baseDir = getAudioDir()) {
	const resolvedBase = path.resolve(baseDir);
	const files = [];

	async function walk(dir) {
		let entries;
		try {
			entries = await fsp.readdir(dir, { withFileTypes: true });
		}
		catch {
			return;
		}

		for (const entry of entries) {
			if (entry.isSymbolicLink()) continue;
			const fullPath = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				await walk(fullPath);
			}
			else if (entry.isFile() && isSupportedAudioFile(entry.name)) {
				files.push(path.relative(resolvedBase, fullPath));
			}
		}
	}

	await walk(resolvedBase);
	return files;
}

module.exports = {
	getAudioDir,
	findAudioFile,
	findAudioFileAsync,
	scanAudioFilesAsync,
	isPathInside,
};
