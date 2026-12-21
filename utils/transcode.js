const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const EventEmitter = require('node:events');
const ffmpegPath = require('ffmpeg-static');
const { validateBitrate, isPathSameOrInside } = require('./validation');

const MAX_STDERR_BYTES = 4096;
const DEFAULT_TRANSCODE_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Transcodes a single audio file to Opus/Ogg format atomically via a temp file.
 * @param {string} inputPath
 * @param {string} outputPath
 * @param {Object} options
 * @returns {Promise<{bitrate: string}>}
 */
async function transcodeFile(inputPath, outputPath, options = {}) {
	const bitrate = options.bitrate || '128k';
	if (!validateBitrate(bitrate)) {
		throw new Error(`Invalid bitrate specified: ${bitrate}`);
	}

	if (!ffmpegPath) {
		throw new Error('FFmpeg binary is not available on this platform.');
	}

	const resolvedInput = path.resolve(inputPath);
	const resolvedOutput = path.resolve(outputPath);
	const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
		? options.timeoutMs
		: DEFAULT_TRANSCODE_TIMEOUT_MS;

	await fs.mkdir(path.dirname(resolvedOutput), { recursive: true });
	const tempOutPath = `${resolvedOutput}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp.ogg`;

	return new Promise((resolve, reject) => {
		const args = [
			'-y',
			'-protocol_whitelist', 'file,pipe',
			'-i', resolvedInput,
			'-vn',
			'-c:a', 'libopus',
			'-b:a', bitrate,
			'-f', 'ogg',
			tempOutPath,
		];

		let settled = false;
		let stderrTail = '';

		const ffmpeg = spawn(ffmpegPath, args, {
			stdio: ['ignore', 'ignore', 'pipe'],
		});

		const timer = setTimeout(() => {
			if (!settled) {
				ffmpeg.kill('SIGKILL');
				finishError(new Error(`FFmpeg timed out after ${timeoutMs}ms`));
			}
		}, timeoutMs);

		if (ffmpeg.stderr) {
			ffmpeg.stderr.on('data', (chunk) => {
				stderrTail += chunk.toString('utf8');
				if (stderrTail.length > MAX_STDERR_BYTES) {
					stderrTail = stderrTail.slice(-MAX_STDERR_BYTES);
				}
			});
		}

		const cleanupTemp = async () => {
			try {
				await fs.unlink(tempOutPath);
			}
			catch {
				// Ignore missing temp file cleanup error
			}
		};

		const finishError = async (err) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			await cleanupTemp();
			reject(err);
		};

		ffmpeg.on('error', (err) => {
			finishError(err);
		});

		ffmpeg.on('close', async (code, signal) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);

			if (code === 0) {
				try {
					await fs.rename(tempOutPath, resolvedOutput);
					resolve({ bitrate });
				}
				catch (renameErr) {
					await cleanupTemp();
					reject(renameErr);
				}
			}
			else {
				await cleanupTemp();
				const reason = signal ? `signal ${signal}` : `code ${code}`;
				const detail = stderrTail.trim();
				reject(new Error(detail ? `FFmpeg process exited with ${reason}: ${detail}` : `FFmpeg process exited with ${reason}`));
			}
		});
	});
}

/**
 * Recursively transcodes all supported audio files in a directory tree.
 * Supports progress reporting via options.onProgress callback or options.emitter (EventEmitter).
 * @param {string} inputDir
 * @param {string} outputDir
 * @param {Object} options
 */
async function transcodeDirectory(inputDir, outputDir, options = {}) {
	const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {
		// Default progress callback noop
	};
	const emitter = options.emitter instanceof EventEmitter ? options.emitter : null;

	const emitEvent = (event) => {
		onProgress(event);
		if (emitter) {
			if (event.type === 'error') {
				emitter.emit('fileError', event);
				if (emitter.listenerCount('error') > 0) {
					emitter.emit('error', event);
				}
			}
			else {
				emitter.emit(event.type, event);
			}
			emitter.emit('progress', event);
		}
	};

	const resolvedInput = path.resolve(inputDir);
	const resolvedOutput = path.resolve(outputDir);
	const outputInsideInput = resolvedOutput !== resolvedInput && isPathSameOrInside(resolvedInput, resolvedOutput);

	await fs.mkdir(resolvedOutput, { recursive: true });

	const supportedExtensions = /\.(mp3|wav|flac|m4a|aac|ogg|opus)$/i;

	async function walk(currentDir) {
		const entries = await fs.readdir(currentDir, { withFileTypes: true });

		for (const entry of entries) {
			if (entry.isSymbolicLink()) continue;
			const srcPath = path.join(currentDir, entry.name);
			const relPath = path.relative(resolvedInput, srcPath);

			if (entry.isDirectory()) {
				if (outputInsideInput && isPathSameOrInside(resolvedOutput, srcPath)) {
					continue;
				}
				await walk(srcPath);
			}
			else if (entry.isFile() && supportedExtensions.test(entry.name)) {
				const outPath = path.join(
					resolvedOutput,
					relPath.replace(/\.[^/.]+$/, '.ogg'),
				);
				await fs.mkdir(path.dirname(outPath), { recursive: true });
				emitEvent({ type: 'start', relativePath: relPath });
				try {
					const res = await transcodeFile(srcPath, outPath, options);
					emitEvent({
						type: 'success',
						relativePath: relPath,
						bitrate: res.bitrate,
					});
				}
				catch (err) {
					emitEvent({
						type: 'error',
						relativePath: relPath,
						error: err.message,
					});
				}
			}
		}
	}

	await walk(resolvedInput);
}

module.exports = {
	transcodeFile,
	transcodeDirectory,
};
