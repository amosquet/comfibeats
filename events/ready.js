const { Events } = require('discord.js');
const { ensureAutoVCForClient } = require('../utils/autoJoin');

module.exports = {
	name: Events.ClientReady,
	once: true,
	async execute(client) {
		console.log(`Ready! Logged in as ${client.user.tag}`);

		try {
			await ensureAutoVCForClient(client);
		}
		finally {
			client.initialAutoJoinComplete = true;
		}
	},
};
