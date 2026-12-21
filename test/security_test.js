const { describe, test, expect, beforeAll, afterAll } = require('bun:test');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { findAudioFile, findAudioFileAsync, isPathInside } = require('../utils/fileSearch');
const {
	SUPPORTED_AUDIO_EXTENSIONS,
	resolvePlaylistFile,
	validateNewPlaylistName,
	validateAudioFolder,
	validateUploadAttachment,
	validateDiscordCdnUrl,
	isValidAudioBuffer,
	sanitizeBackticks,
} = require('../utils/validation');

describe('Security Verification: Path Traversal & Sandboxing', () => {
	let tempRoot;
	let audioDir;
	let playlistsDir;
	let testSubdir;
	let testAudioFile;
	let outsideSecret;
	let symlinkEscape;
	let originalAudioDir;

	beforeAll(() => {
		originalAudioDir = process.env.AUDIO_DIR;
		tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'comfibeats-sec-test-'));
		audioDir = path.join(tempRoot, 'audio');
		playlistsDir = path.join(tempRoot, 'playlists');
		testSubdir = path.join(audioDir, '_sec_test_sub');
		testAudioFile = path.join(testSubdir, 'sec_sample.mp3');
		outsideSecret = path.join(tempRoot, 'secret.mp3');
		symlinkEscape = path.join(audioDir, 'escape.mp3');

		fs.mkdirSync(testSubdir, { recursive: true });
		fs.mkdirSync(playlistsDir, { recursive: true });
		fs.writeFileSync(testAudioFile, 'ID3dummy audio data');
		fs.writeFileSync(outsideSecret, 'ID3secret data');
		fs.symlinkSync(outsideSecret, symlinkEscape);
		process.env.AUDIO_DIR = audioDir;
	});

	afterAll(() => {
		if (originalAudioDir === undefined) {
			delete process.env.AUDIO_DIR;
		}
		else {
			process.env.AUDIO_DIR = originalAudioDir;
		}
		if (tempRoot && fs.existsSync(tempRoot)) {
			fs.rmSync(tempRoot, { recursive: true, force: true });
		}
	});

	describe('SEC-CRIT-01: utils/fileSearch.js path traversal & symlink protection', () => {
		test('isPathInside correctly detects paths inside and outside directory', () => {
			const base = path.resolve('/var/data/audio');
			expect(isPathInside(base, path.resolve('/var/data/audio/track.mp3'))).toBe(true);
			expect(isPathInside(base, path.resolve('/var/data/audio/sub/track.mp3'))).toBe(true);
			expect(isPathInside(base, path.resolve('/var/data/audio/..track.mp3'))).toBe(true);
			expect(isPathInside(base, path.resolve('/var/data/secret.txt'))).toBe(false);
			expect(isPathInside(base, path.resolve('/etc/passwd'))).toBe(false);
			expect(isPathInside(base, path.resolve('/var/data/audio/../secret.txt'))).toBe(false);
		});

		test('findAudioFile blocks directory traversal sequences outright', () => {
			expect(findAudioFile('../../guild_settings.json')).toBeNull();
			expect(findAudioFile('../../../etc/passwd')).toBeNull();
			expect(findAudioFile('../../../sec_sample.mp3')).toBeNull();
			expect(findAudioFile('_sec_test_sub/../../secret.mp3')).toBeNull();
			expect(findAudioFile('backtick` @everyone/sec_sample.mp3')).not.toBeNull();
			expect(sanitizeBackticks('backtick` @everyone\nline2')).toBe('backtick\' @everyone line2');
		});

		test('findAudioFile blocks absolute paths pointing outside audio directory', () => {
			expect(findAudioFile('/etc/passwd')).toBeNull();
			expect(findAudioFile(outsideSecret)).toBeNull();
			expect(findAudioFile(testAudioFile)).toBeNull();
		});

		test('findAudioFile and findAudioFileAsync block symlink escapes', async () => {
			expect(findAudioFile('escape.mp3')).toBeNull();
			expect(await findAudioFileAsync('escape.mp3')).toBeNull();
		});

		test('findAudioFile safely handles invalid or empty inputs', () => {
			expect(findAudioFile('')).toBeNull();
			expect(findAudioFile(null)).toBeNull();
			expect(findAudioFile(undefined)).toBeNull();
			expect(findAudioFile(12345)).toBeNull();
			expect(findAudioFile({})).toBeNull();
			expect(findAudioFile('track.mp3\0.wav')).toBeNull();
		});

		test('findAudioFile and findAudioFileAsync find valid audio files inside subdirectories', async () => {
			const realTestAudioFile = fs.realpathSync(testAudioFile);
			expect(findAudioFile('_sec_test_sub/sec_sample.mp3')).toBe(realTestAudioFile);
			expect(findAudioFile('sec_sample.mp3')).toBe(realTestAudioFile);
			expect(await findAudioFileAsync('sec_sample.mp3')).toBe(realTestAudioFile);
		});
	});

	describe('SEC-CRIT-02: Playlist name traversal and validation (real utils/validation.js)', () => {
		test('sanitizes playlist names and blocks traversal sequences', () => {
			const result1 = resolvePlaylistFile('../../evil', playlistsDir);
			expect(result1.valid).toBe(true);
			expect(result1.name).toBe('evil.json');
			expect(isPathInside(playlistsDir, result1.path)).toBe(true);

			const result2 = resolvePlaylistFile('../../../etc/passwd', playlistsDir);
			expect(result2.valid).toBe(true);
			expect(result2.name).toBe('passwd.json');
			expect(isPathInside(playlistsDir, result2.path)).toBe(true);

			const result3 = resolvePlaylistFile('my_lofi_list', playlistsDir);
			expect(result3.valid).toBe(true);
			expect(result3.name).toBe('my_lofi_list.json');
			expect(result3.path).toBe(path.resolve(playlistsDir, 'my_lofi_list.json'));

			expect(resolvePlaylistFile('', playlistsDir).valid).toBe(false);
			expect(resolvePlaylistFile('evil\0name', playlistsDir).valid).toBe(false);
		});
	});

	describe('SEC-CRIT-03: generateplaylist validation (real utils/validation.js)', () => {
		test('rejects malicious or invalid playlist names', () => {
			expect(validateNewPlaylistName('../../../', playlistsDir).valid).toBe(false);
			expect(validateNewPlaylistName('$$$###', playlistsDir).valid).toBe(false);
			expect(validateNewPlaylistName('', playlistsDir).valid).toBe(false);
		});

		test('sanitizes valid names and strips trailing .json suffix', () => {
			const res1 = validateNewPlaylistName('my-playlist_01', playlistsDir);
			expect(res1.valid).toBe(true);
			expect(res1.safePlaylistName).toBe('my-playlist_01');

			const res2 = validateNewPlaylistName('chill.json', playlistsDir);
			expect(res2.valid).toBe(true);
			expect(res2.safePlaylistName).toBe('chill');
			expect(res2.name).toBe('chill.json');
		});

		test('rejects directory traversal in folder option', () => {
			expect(validateAudioFolder('../../', audioDir).valid).toBe(false);
			expect(validateAudioFolder('/etc', audioDir).valid).toBe(false);
			expect(validateAudioFolder('../commands', audioDir).valid).toBe(false);
			expect(validateAudioFolder('sub/../../outside', audioDir).valid).toBe(false);
		});

		test('accepts valid subfolder inside audio directory', () => {
			const res = validateAudioFolder('subfolder', audioDir);
			expect(res.valid).toBe(true);
			expect(res.audioPath).toBe(path.resolve(audioDir, 'subfolder'));
		});
	});

	describe('SEC-CRIT-04: upload validation (real utils/validation.js)', () => {
		test('rejects unsupported file extensions', () => {
			expect(validateUploadAttachment('malicious.exe', 1000, '123456789012345678', audioDir).valid).toBe(false);
			expect(validateUploadAttachment('script.sh', 1000, '123456789012345678', audioDir).valid).toBe(false);
			expect(validateUploadAttachment('config.json', 1000, '123456789012345678', audioDir).valid).toBe(false);
			expect(validateUploadAttachment('index.js', 1000, '123456789012345678', audioDir).valid).toBe(false);
		});

		test('rejects files exceeding maximum size', () => {
			expect(validateUploadAttachment('huge_song.mp3', 51 * 1024 * 1024, '123456789012345678', audioDir).valid).toBe(false);
		});

		test('sanitizes traversal sequences and strips dangerous path characters', () => {
			const res1 = validateUploadAttachment('../../exploit.mp3', 1024, '123456789012345678', audioDir);
			expect(res1.valid).toBe(true);
			expect(res1.finalFilename).toBe('exploit.mp3');
			expect(res1.destPath.startsWith(path.resolve(audioDir, '123456789012345678'))).toBe(true);
		});

		test('accepts valid audio attachments within size limits', () => {
			for (const ext of SUPPORTED_AUDIO_EXTENSIONS) {
				const res = validateUploadAttachment(`valid_audio${ext}`, 5 * 1024 * 1024, '123456789012345678', audioDir);
				expect(res.valid).toBe(true);
				expect(res.finalFilename).toBe(`valid_audio${ext}`);
			}
		});

		test('validates Discord CDN URLs and rejects untrusted hosts/protocols', () => {
			expect(validateDiscordCdnUrl('https://cdn.discordapp.com/attachments/1/2/song.mp3')).toBe(true);
			expect(validateDiscordCdnUrl('https://media.discordapp.net/attachments/1/2/song.mp3')).toBe(true);
			expect(validateDiscordCdnUrl('http://cdn.discordapp.com/attachments/1/2/song.mp3')).toBe(false);
			expect(validateDiscordCdnUrl('https://evil.example.com/song.mp3')).toBe(false);
			expect(validateDiscordCdnUrl('file:///etc/passwd')).toBe(false);
		});

		test('validates audio magic-byte headers', () => {
			expect(isValidAudioBuffer(Buffer.from('ID3\x04\x00\x00\x00'), '.mp3')).toBe(true);
			expect(isValidAudioBuffer(Buffer.from([0xff, 0xfb, 0x90, 0x00]), '.mp3')).toBe(true);
			expect(isValidAudioBuffer(Buffer.from('RIFF\x24\x00\x00\x00WAVE'), '.wav')).toBe(true);
			expect(isValidAudioBuffer(Buffer.from('fLaC\x00\x00\x00\x22'), '.flac')).toBe(true);
			expect(isValidAudioBuffer(Buffer.from('OggS\x00\x02\x00\x00'), '.ogg')).toBe(true);
			expect(isValidAudioBuffer(Buffer.from('OggS\x00\x02\x00\x00'), '.opus')).toBe(true);
			expect(isValidAudioBuffer(Buffer.from('\x00\x00\x00\x18ftypM4A '), '.m4a')).toBe(true);
			expect(isValidAudioBuffer(Buffer.from('#!/bin/sh\necho pwn'), '.mp3')).toBe(false);
		});
	});
});
