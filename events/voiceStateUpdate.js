const { Events } = require('discord.js');
const { getVoiceConnection, VoiceConnectionStatus } = require('@discordjs/voice');
const { getConfig } = require('../utils/configManager');
const { captureException } = require('../utils/sentry');

module.exports = {
	name: Events.VoiceStateUpdate,
	async execute(oldState, newState) {
		try {
			const client = oldState.client || newState.client;
			const botId = client.user?.id;
			if (!botId) return;

			const guildId = oldState.guild.id;

			// 1. Bot's own voice state changed
			if (oldState.id === botId) {
				if (oldState.channelId && !newState.channelId) {
					const queue =
						client.musicQueues?.get(guildId) ||
						client.musicQueue?.get(guildId);
					if (queue && queue.isReconnecting) {
						console.log(
							`[VoiceStateUpdate] Bot voice state cleared while reconnecting in guild ${oldState.guild.name} (${guildId}). Deferring to reconnect handler.`,
						);
						if (typeof queue.wakeReconnect === 'function') {
							queue.wakeReconnect();
						}
						return;
					}
					console.log(
						`[VoiceStateUpdate] Bot disconnected from VC in guild ${oldState.guild.name} (${guildId}). Cleaning up queue.`,
					);
					if (queue) {
						if (typeof queue.destroy === 'function') {
							queue.destroy();
						}
						else {
							if (queue.player && typeof queue.player.stop === 'function') {
								queue.player.stop(true);
							}
							if (
								queue.connection &&
								typeof queue.connection.destroy === 'function' &&
								queue.connection.state?.status !== VoiceConnectionStatus.Destroyed
							) {
								try {
									queue.connection.destroy();
								}
								catch (destroyErr) {
									console.error('[VoiceStateUpdate] Error destroying connection:', destroyErr);
								}
							}
							client.musicQueues?.delete(guildId);
							client.musicQueue?.delete(guildId);
						}
					}
					const connection = getVoiceConnection(guildId);
					if (connection && connection.state?.status !== VoiceConnectionStatus.Destroyed) {
						try {
							connection.destroy();
						}
						catch (destroyErr) {
							console.error('[VoiceStateUpdate] Error destroying orphaned connection:', destroyErr);
						}
					}
					return;
				}

				if (
					oldState.channelId &&
					newState.channelId &&
					oldState.channelId !== newState.channelId
				) {
					console.log(
						`[VoiceStateUpdate] Bot moved to voice channel ${newState.channel?.name} in guild ${newState.guild.name}.`,
					);
					const queue =
						client.musicQueues?.get(guildId) ||
						client.musicQueue?.get(guildId);
					if (queue) {
						queue.voiceChannel = newState.channel;
					}
				}
			}

			// 2. Check empty-channel state only when the change involves the bot's current channel
			const botMember = newState.guild.members.me || oldState.guild.members.me;
			const botVoiceChannel = botMember?.voice?.channel;

			if (botVoiceChannel) {
				const involvesBotChannel =
					oldState.channelId === botVoiceChannel.id ||
					newState.channelId === botVoiceChannel.id;
				if (!involvesBotChannel) return;

				const queue =
					client.musicQueues?.get(guildId) ||
					client.musicQueue?.get(guildId);

				if (!queue) return;

				// 24/7 autoVC guilds should stay connected and keep playing even when the VC is empty
				let autoVCEnabled = false;
				try {
					const config = await getConfig();
					autoVCEnabled = Boolean(config[guildId]?.settings?.autoVC);
				}
				catch (configErr) {
					console.error('[VoiceStateUpdate] Error reading config for autoVC:', configErr);
				}

				if (autoVCEnabled) {
					if (typeof queue.clearEmptyChannelTimer === 'function') {
						queue.clearEmptyChannelTimer();
					}
					return;
				}

				const humanMembers = botVoiceChannel.members.filter(
					(member) => !member.user.bot,
				);

				if (humanMembers.size === 0) {
					if (typeof queue.startEmptyChannelTimer === 'function') {
						queue.startEmptyChannelTimer();
					}
					else if (typeof queue.startIdleTimer === 'function') {
						queue.startIdleTimer();
					}
				}
				else if (typeof queue.clearEmptyChannelTimer === 'function') {
					queue.clearEmptyChannelTimer();
				}
			}
		}
		catch (error) {
			console.error('[VoiceStateUpdate Error]:', error);
			captureException(error);
		}
	},
};
