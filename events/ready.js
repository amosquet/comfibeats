const { Events } = require('discord.js');
const { joinVoiceChannel } = require('@discordjs/voice');
const { getConfig } = require('../utils/configManager');
const { GuildQueue } = require('../structures/GuildQueue');
const { resolvePlaylistFile } = require('../utils/validation');
const { scanAudioFilesAsync } = require('../utils/fileSearch');
const { attachSafeVoiceListeners } = require('../utils/voice');
const { captureException } = require('../utils/sentry');
const path = require('node:path');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');

async function resolveStartupSongs(defaultPlaylist, playlistsDir, guildName) {
	if (defaultPlaylist) {
		const resolved = resolvePlaylistFile(defaultPlaylist, playlistsDir);

		if (resolved.valid && existsSync(resolved.path)) {
			try {
				const data = await fs.readFile(resolved.path, 'utf8');
				const songs = JSON.parse(data);

				if (Array.isArray(songs) && songs.length > 0) {
					return { songs, label: resolved.name };
				}
				console.warn(
					`Auto-play playlist ${resolved.name} is empty in ${guildName}. Falling back to audio library scan.`,
				);
			}
			catch (err) {
				captureException(err);
				console.error(
					`Error reading auto-play playlist for ${guildName}:`,
					err,
				);
			}
		}
		else {
			console.warn(
				`Auto-play playlist ${defaultPlaylist} not found or invalid in ${guildName}. Falling back to audio library scan.`,
			);
		}
	}

	const scanned = await scanAudioFilesAsync();
	return { songs: scanned, label: 'All Tracks (Deep Scan)' };
}

module.exports = {
	name: Events.ClientReady,
	once: true,
	async execute(client) {
		console.log(`Ready! Logged in as ${client.user.tag}`);

		let config;
		try {
			config = await getConfig();
		}
		catch (err) {
			captureException(err);
			console.error('Failed to load guild configurations on startup:', err);
			return;
		}

		if (!config || typeof config !== 'object') return;

		const playlistsDir = path.resolve(__dirname, '../playlists');

		for (const guildId of Object.keys(config)) {
			const guildConfig = config[guildId];
			if (
				!guildConfig ||
				!guildConfig.settings ||
				!guildConfig.settings.autoVC ||
				!guildConfig.settings.vcId
			) {
				continue;
			}

			const guild = client.guilds.cache.get(guildId);
			if (!guild) continue;

			try {
				let channel = guild.channels.cache.get(guildConfig.settings.vcId);
				if (!channel && typeof guild.channels.fetch === 'function') {
					channel = await guild.channels.fetch(guildConfig.settings.vcId).catch(() => null);
				}

				if (!channel || !channel.isVoiceBased()) {
					console.error(
						`Could not find valid voice channel ${guildConfig.settings.vcId} in guild ${guild.name}`,
					);
					continue;
				}

				const existingQueue =
					client.musicQueues?.get(guildId) || client.musicQueue?.get(guildId);
				if (existingQueue) {
					if (typeof existingQueue.destroy === 'function') {
						if (existingQueue.connection) {
							attachSafeVoiceListeners(existingQueue.connection, guildId);
						}
						existingQueue.destroy({ destroyConnection: false });
					}
					else if (existingQueue.player) {
						existingQueue.player.stop(true);
					}
				}

				const autoPlayEnabled = Boolean(guildConfig.settings.autoPlay);
				const defaultPlaylist = guildConfig.settings.defaultPlaylist;

				if (autoPlayEnabled) {
					const { songs, label } = await resolveStartupSongs(
						defaultPlaylist,
						playlistsDir,
						guild.name,
					);

					if (songs.length > 0) {
						console.log(
							`Auto-playing: ${label} (${songs.length} tracks) in ${guild.name} (${channel.name})`,
						);
						const shuffleEnabled = Boolean(guildConfig.settings.shuffle);
						const queue = new GuildQueue(guild, null, channel);
						queue.setPlaylist(songs, shuffleEnabled, false);
						if (client.musicQueues) client.musicQueues.set(guildId, queue);
						if (client.musicQueue) client.musicQueue.set(guildId, queue);

						const started = await queue.play();
						if (started) {
							continue;
						}

						// Keep the bot connected to VC even if no tracks were playable
						console.warn(
							`Auto-play could not start any tracks in ${guild.name}. Staying in VC without active playback.`,
						);
						if (queue.connection) {
							attachSafeVoiceListeners(queue.connection, guildId);
						}
						queue.destroy({ destroyConnection: false });
						continue;
					}
					else {
						console.warn(
							`Auto-play found no playable audio files for ${guild.name}. Joining VC only.`,
						);
					}
				}

				const connection = joinVoiceChannel({
					channelId: channel.id,
					guildId: guild.id,
					adapterCreator: guild.voiceAdapterCreator,
				});
				attachSafeVoiceListeners(connection, guildId);
				console.log(
					`Auto-joined voice channel ${channel.name} in guild ${guild.name} (${guildId})`,
				);
			}
			catch (error) {
				captureException(error);
				console.error(
					`Failed to auto-join or auto-play in guild ${guildId}:`,
					error,
				);
			}
		}
	},
};
