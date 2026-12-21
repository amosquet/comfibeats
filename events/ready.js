const { Events } = require('discord.js');
const { joinVoiceChannel } = require('@discordjs/voice');
const { getConfig } = require('../utils/configManager');
const { GuildQueue } = require('../structures/GuildQueue');
const { resolvePlaylistFile } = require('../utils/validation');
const { attachSafeVoiceListeners } = require('../utils/voice');
const { captureException } = require('../utils/sentry');
const path = require('node:path');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');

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
				const channel = guild.channels.cache.get(guildConfig.settings.vcId);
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
						const sameChannel = existingQueue.voiceChannel?.id === channel.id;
						if (sameChannel && existingQueue.connection) {
							attachSafeVoiceListeners(existingQueue.connection, guildId);
						}
						existingQueue.destroy({ destroyConnection: !sameChannel });
					}
					else if (existingQueue.player) {
						existingQueue.player.stop(true);
					}
				}

				const autoPlayEnabled = Boolean(guildConfig.settings.autoPlay);
				const defaultPlaylist = guildConfig.settings.defaultPlaylist;

				if (autoPlayEnabled && defaultPlaylist) {
					const resolved = resolvePlaylistFile(defaultPlaylist, playlistsDir);

					if (resolved.valid && existsSync(resolved.path)) {
						try {
							const data = await fs.readFile(resolved.path, 'utf8');
							const songs = JSON.parse(data);

							if (Array.isArray(songs) && songs.length > 0) {
								console.log(
									`Auto-playing playlist: ${resolved.name} in ${guild.name} (${channel.name})`,
								);
								const shuffleEnabled = Boolean(guildConfig.settings.shuffle);
								const queue = new GuildQueue(guild, null, channel);
								queue.setPlaylist(songs, shuffleEnabled);
								if (client.musicQueues) client.musicQueues.set(guildId, queue);
								if (client.musicQueue) client.musicQueue.set(guildId, queue);
								await queue.play();
								continue;
							}
							else {
								console.warn(
									`Auto-play playlist ${resolved.name} is empty in ${guild.name}. Joining VC only.`,
								);
							}
						}
						catch (err) {
							captureException(err);
							console.error(
								`Error reading auto-play playlist for ${guild.name}:`,
								err,
							);
						}
					}
					else {
						console.warn(
							`Auto-play failed: Playlist file ${defaultPlaylist} not found or invalid. Joining VC only.`,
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
