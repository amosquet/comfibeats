const path = require('node:path');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const {
	joinVoiceChannel,
	getVoiceConnection,
	VoiceConnectionStatus,
} = require('@discordjs/voice');
const { getConfig } = require('./configManager');
const { GuildQueue } = require('../structures/GuildQueue');
const { resolvePlaylistFile } = require('./validation');
const { scanAudioFilesAsync } = require('./fileSearch');
const { attachSafeVoiceListeners } = require('./voice');
const { captureException } = require('./sentry');

function markGuildManuallyStopped(client, guildId) {
	if (!client || !guildId) return;
	if (!client.manuallyStoppedGuilds) {
		client.manuallyStoppedGuilds = new Set();
	}
	client.manuallyStoppedGuilds.add(guildId);
}

function clearGuildManuallyStopped(client, guildId) {
	if (!client?.manuallyStoppedGuilds || !guildId) return;
	client.manuallyStoppedGuilds.delete(guildId);
}

function isGuildManuallyStopped(client, guildId) {
	return Boolean(client?.manuallyStoppedGuilds?.has(guildId));
}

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

async function ensureAutoVCForGuild(client, guildId, guildConfig, { playlistsDir } = {}) {
	if (
		!guildConfig ||
		!guildConfig.settings ||
		!guildConfig.settings.autoVC ||
		!guildConfig.settings.vcId
	) {
		return;
	}

	if (isGuildManuallyStopped(client, guildId)) return;

	if (!client._autoVCRecovering) {
		client._autoVCRecovering = new Set();
	}
	if (client._autoVCRecovering.has(guildId)) return;
	client._autoVCRecovering.add(guildId);

	try {
		const guild = client.guilds.cache.get(guildId);
		if (!guild) return;

		let preservedState = null;
		const existingQueue =
			client.musicQueues?.get(guildId) || client.musicQueue?.get(guildId);
		if (existingQueue && !existingQueue.isDestroyed) {
			if (existingQueue.connection?.state?.status !== VoiceConnectionStatus.Destroyed) {
				if (existingQueue.isReconnecting && typeof existingQueue.wakeReconnect === 'function') {
					existingQueue.wakeReconnect();
				}
				return;
			}
			preservedState = existingQueue.songs?.length > 0
				? {
					songs: [...existingQueue.songs],
					index: existingQueue.index,
					isSingleTrack: Boolean(existingQueue.isSingleTrack),
				}
				: null;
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

		let channel = guild.channels.cache.get(guildConfig.settings.vcId);
		if (!channel && typeof guild.channels.fetch === 'function') {
			channel = await guild.channels.fetch(guildConfig.settings.vcId).catch(() => null);
		}

		if (!channel || !channel.isVoiceBased()) {
			console.error(
				`Could not find valid voice channel ${guildConfig.settings.vcId} in guild ${guild.name}`,
			);
			return;
		}

		const autoPlayEnabled = Boolean(guildConfig.settings.autoPlay);

		if (!autoPlayEnabled && !preservedState) {
			const existingConnection = getVoiceConnection(guildId);
			if (
				existingConnection &&
				existingConnection.state?.status !== VoiceConnectionStatus.Destroyed
			) {
				if (existingConnection.state?.status === VoiceConnectionStatus.Disconnected) {
					existingConnection.rejoin();
				}
				return;
			}
		}

		if (autoPlayEnabled || preservedState) {
			const resolvedPlaylistsDir = playlistsDir || path.resolve(__dirname, '../playlists');
			let songs = [];
			let label = '';
			let restoredIndex = 0;
			let restoredSingleTrack = false;

			if (preservedState) {
				songs = preservedState.songs;
				label = 'active playlist';
				restoredIndex = preservedState.index;
				restoredSingleTrack = preservedState.isSingleTrack;
			}
			else {
				const resolved = await resolveStartupSongs(
					guildConfig.settings.defaultPlaylist,
					resolvedPlaylistsDir,
					guild.name,
				);
				songs = resolved.songs;
				label = resolved.label;
			}

			if (songs.length > 0) {
				console.log(
					`Auto-playing: ${label} (${songs.length} tracks) in ${guild.name} (${channel.name})`,
				);
				const shuffleEnabled = Boolean(guildConfig.settings.shuffle);
				const queue = new GuildQueue(guild, null, channel);
				if (preservedState) {
					queue.setPlaylist(songs, false, restoredSingleTrack);
					queue.index = Math.min(Math.max(restoredIndex, 0), songs.length - 1);
				}
				else {
					queue.setPlaylist(songs, shuffleEnabled, false);
				}
				if (client.musicQueues) client.musicQueues.set(guildId, queue);
				if (client.musicQueue) client.musicQueue.set(guildId, queue);

				const started = await queue.play();
				if (started) {
					return;
				}

				// Keep the bot connected to VC even if no tracks were playable
				console.warn(
					`Auto-play could not start any tracks in ${guild.name}. Staying in VC without active playback.`,
				);
				if (queue.connection) {
					attachSafeVoiceListeners(queue.connection, guildId);
				}
				queue.destroy({ destroyConnection: false });
				return;
			}

			console.warn(
				`Auto-play found no playable audio files for ${guild.name}. Joining VC only.`,
			);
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
	finally {
		client._autoVCRecovering.delete(guildId);
	}
}

async function ensureAutoVCForClient(client, { shardId, playlistsDir } = {}) {
	let config;
	try {
		config = await getConfig();
	}
	catch (err) {
		captureException(err);
		console.error('Failed to load guild configurations for autoVC:', err);
		return;
	}

	if (!config || typeof config !== 'object') return;

	for (const guildId of Object.keys(config)) {
		if (shardId !== undefined) {
			const guild = client.guilds.cache.get(guildId);
			if (!guild || (guild.shardId !== undefined && guild.shardId !== shardId)) {
				continue;
			}
		}
		await ensureAutoVCForGuild(client, guildId, config[guildId], { playlistsDir });
	}
}

async function handleShardRecovered(client, shardId, eventName = 'ShardResume') {
	if (!client?.initialAutoJoinComplete) return;

	console.log(
		`[${eventName}] Shard ${shardId} recovered. Waking reconnecting queues and verifying 24/7 autoVC guilds.`,
	);

	if (client.musicQueues) {
		for (const queue of client.musicQueues.values()) {
			if (
				shardId !== undefined &&
				queue.guild?.shardId !== undefined &&
				queue.guild.shardId !== shardId
			) {
				continue;
			}
			if (!queue.isDestroyed && queue.isReconnecting && typeof queue.wakeReconnect === 'function') {
				queue.wakeReconnect();
			}
		}
	}

	await ensureAutoVCForClient(client, { shardId });
}

module.exports = {
	markGuildManuallyStopped,
	clearGuildManuallyStopped,
	isGuildManuallyStopped,
	resolveStartupSongs,
	ensureAutoVCForGuild,
	ensureAutoVCForClient,
	handleShardRecovered,
};
