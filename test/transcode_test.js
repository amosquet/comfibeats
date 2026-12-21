const { describe, test, expect, beforeAll, afterAll } = require('bun:test');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const EventEmitter = require('node:events');
const ffmpegPath = require('ffmpeg-static');
const { transcodeFile, transcodeDirectory } = require('../utils/transcode');

describe('Transcode Pipeline Verification: utils/transcode.js', () => {
	let tempBase;
	let tempInDir;
	let tempOutDir;
	let sampleWav;
	let subSampleWav;
	let invalidSample;
	let textFile;

	beforeAll(() => {
		tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'comfibeats-transcode-test-'));
		tempInDir = path.resolve(tempBase, 'input');
		tempOutDir = path.resolve(tempBase, 'output');
		sampleWav = path.resolve(tempInDir, 'sample.wav');
		subSampleWav = path.resolve(tempInDir, 'sub', 'nested_sample.wav');
		invalidSample = path.resolve(tempInDir, 'corrupt.mp3');
		textFile = path.resolve(tempInDir, 'readme.txt');

		fs.mkdirSync(path.resolve(tempInDir, 'sub'), { recursive: true });
		fs.mkdirSync(tempOutDir, { recursive: true });

		const r1 = spawnSync(ffmpegPath, [
			'-f', 'lavfi',
			'-i', 'sine=frequency=440:duration=0.2',
			'-y', sampleWav,
		]);
		expect(r1.status).toBe(0);

		const r2 = spawnSync(ffmpegPath, [
			'-f', 'lavfi',
			'-i', 'sine=frequency=880:duration=0.2',
			'-y', subSampleWav,
		]);
		expect(r2.status).toBe(0);

		fs.writeFileSync(invalidSample, 'THIS_IS_NOT_A_VALID_AUDIO_STREAM_HEADER');
		fs.writeFileSync(textFile, 'This should be ignored by the transcoder.');
	});

	afterAll(() => {
		if (tempBase && fs.existsSync(tempBase)) {
			fs.rmSync(tempBase, { recursive: true, force: true });
		}
	});

	describe('transcodeFile()', () => {
		test('successfully transcodes a single audio file to Opus/Ogg format', async () => {
			const targetOgg = path.resolve(tempOutDir, 'single_test.ogg');
			const result = await transcodeFile(sampleWav, targetOgg, { bitrate: '96k' });

			expect(result).toBeDefined();
			expect(result.bitrate).toBe('96k');
			expect(fs.existsSync(targetOgg)).toBe(true);
			expect(fs.statSync(targetOgg).size).toBeGreaterThan(0);
		});

		test('safely transcodes an .ogg file in place without truncating source', async () => {
			const oggPath = path.resolve(tempOutDir, 'inplace.ogg');
			await transcodeFile(sampleWav, oggPath, { bitrate: '96k' });
			expect(fs.statSync(oggPath).size).toBeGreaterThan(0);

			await transcodeFile(oggPath, oggPath, { bitrate: '64k' });
			expect(fs.statSync(oggPath).size).toBeGreaterThan(0);
		});

		test('rejects invalid bitrate arguments', async () => {
			const targetOgg = path.resolve(tempOutDir, 'bad_bitrate.ogg');
			let caughtErr = null;
			try {
				await transcodeFile(sampleWav, targetOgg, { bitrate: 'not-a-bitrate' });
			}
			catch (err) {
				caughtErr = err;
			}
			expect(caughtErr).toBeDefined();
			expect(caughtErr.message).toContain('Invalid bitrate');
		});

		test('uses default 128k bitrate when none is specified', async () => {
			const targetOgg = path.resolve(tempOutDir, 'default_bitrate.ogg');
			const result = await transcodeFile(sampleWav, targetOgg);

			expect(result.bitrate).toBe('128k');
			expect(fs.existsSync(targetOgg)).toBe(true);
		});

		test('rejects with descriptive error when input file does not exist', async () => {
			const nonExistent = path.resolve(tempInDir, 'ghost.wav');
			const targetOgg = path.resolve(tempOutDir, 'ghost.ogg');

			let caughtErr = null;
			try {
				await transcodeFile(nonExistent, targetOgg);
			}
			catch (err) {
				caughtErr = err;
			}

			expect(caughtErr).toBeDefined();
			expect(caughtErr.message).toContain('FFmpeg process exited with');
		});

		test('rejects with error when input audio file is corrupt and leaves no partial file', async () => {
			const targetOgg = path.resolve(tempOutDir, 'corrupt_out.ogg');

			let caughtErr = null;
			try {
				await transcodeFile(invalidSample, targetOgg);
			}
			catch (err) {
				caughtErr = err;
			}

			expect(caughtErr).toBeDefined();
			expect(caughtErr.message).toContain('FFmpeg process exited with');
			expect(fs.existsSync(targetOgg)).toBe(false);
		});
	});

	describe('transcodeDirectory()', () => {
		test('recursively transcodes supported audio and emits progress events', async () => {
			const outDir = path.resolve(tempBase, 'dir_output');
			const eventsList = [];
			const emitter = new EventEmitter();

			emitter.on('progress', (e) => {
				eventsList.push(e);
			});

			// Intentionally do NOT attach an 'error' listener to verify batch does not crash
			await transcodeDirectory(tempInDir, outDir, {
				bitrate: '128k',
				emitter: emitter,
			});

			expect(fs.existsSync(path.resolve(outDir, 'sample.ogg'))).toBe(true);
			expect(fs.existsSync(path.resolve(outDir, 'sub', 'nested_sample.ogg'))).toBe(true);
			expect(fs.existsSync(path.resolve(outDir, 'readme.txt'))).toBe(false);
			expect(fs.existsSync(path.resolve(outDir, 'readme.ogg'))).toBe(false);

			const startEvents = eventsList.filter((e) => e.type === 'start');
			const successEvents = eventsList.filter((e) => e.type === 'success');
			const errorEvents = eventsList.filter((e) => e.type === 'error');

			expect(startEvents.length).toBeGreaterThanOrEqual(2);
			expect(successEvents.length).toBe(2);
			expect(errorEvents.length).toBe(1);
			expect(errorEvents[0].relativePath).toBe('corrupt.mp3');
		});

		test('skips outputDir when nested inside inputDir to avoid infinite recursion', async () => {
			const nestedRoot = path.resolve(tempBase, 'nested_input');
			const nestedOut = path.resolve(nestedRoot, 'transcoded');
			fs.mkdirSync(nestedRoot, { recursive: true });
			fs.copyFileSync(sampleWav, path.resolve(nestedRoot, 'one.wav'));

			const successEvents = [];
			await transcodeDirectory(nestedRoot, nestedOut, {
				bitrate: '64k',
				onProgress: (event) => {
					if (event.type === 'success') successEvents.push(event);
				},
			});

			expect(successEvents.length).toBe(1);
			expect(fs.existsSync(path.resolve(nestedOut, 'one.ogg'))).toBe(true);
		});

		test('supports direct onProgress callback without EventEmitter', async () => {
			const outDir = path.resolve(tempBase, 'callback_output');
			const callbacks = [];

			await transcodeDirectory(tempInDir, outDir, {
				bitrate: '64k',
				onProgress: (event) => callbacks.push(event),
			});

			expect(callbacks.length).toBeGreaterThan(0);
			const successList = callbacks.filter((e) => e.type === 'success');
			expect(successList.length).toBe(2);
			expect(successList[0].bitrate).toBe('64k');
		});
	});
});
