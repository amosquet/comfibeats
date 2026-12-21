const { REST, Routes } = require('discord.js');
const fs = require('node:fs');
const path = require('node:path');

const token = process.env.DISCORD_AUTH;
const clientId = process.env.CLIENT_ID;
const deployGlobal = process.argv.includes('--global');

if (!token || !clientId) {
	console.error('Error: DISCORD_AUTH and CLIENT_ID environment variables must be set.');
	process.exit(1);
}

const commands = [];
const foldersPath = path.join(__dirname, 'commands');
if (fs.existsSync(foldersPath)) {
	const commandFolders = fs.readdirSync(foldersPath);

	for (const folder of commandFolders) {
		const commandsPath = path.join(foldersPath, folder);
		if (!fs.statSync(commandsPath).isDirectory()) continue;

		const commandFiles = fs.readdirSync(commandsPath).filter((file) => file.endsWith('.js'));
		for (const file of commandFiles) {
			const filePath = path.join(commandsPath, file);
			const command = require(filePath);
			if ('data' in command && 'execute' in command) {
				commands.push(command.data.toJSON());
			}
			else {
				console.warn(`[WARNING] The command at ${filePath} is missing a required "data" or "execute" property.`);
			}
		}
	}
}

const guildSettingsPath = process.env.GUILD_SETTINGS_PATH
	? path.resolve(process.env.GUILD_SETTINGS_PATH)
	: path.join(__dirname, 'guild_settings.json');

let guildIds = [];
if (!deployGlobal && fs.existsSync(guildSettingsPath)) {
	try {
		const guildSettings = JSON.parse(fs.readFileSync(guildSettingsPath, 'utf8'));
		if (guildSettings && typeof guildSettings === 'object' && !Array.isArray(guildSettings)) {
			guildIds = Object.keys(guildSettings);
		}
	}
	catch (err) {
		console.error(`Failed to parse ${guildSettingsPath}:`, err);
		process.exit(1);
	}
}

const rest = new REST().setToken(token);

(async () => {
	try {
		console.log(`Started refreshing ${commands.length} application (/) commands.`);

		if (deployGlobal || guildIds.length === 0) {
			const reason = deployGlobal
				? '--global flag provided'
				: `no guilds found in ${path.basename(guildSettingsPath)}`;
			console.log(`Deploying commands globally (${reason}).`);
			const data = await rest.put(Routes.applicationCommands(clientId), { body: commands });
			console.log(`Successfully reloaded ${data.length} global application (/) commands.`);
			return;
		}

		let failures = 0;
		for (const guildId of guildIds) {
			try {
				const data = await rest.put(Routes.applicationGuildCommands(clientId, guildId), { body: commands });
				console.log(`Successfully reloaded ${data.length} application (/) commands in guild ${guildId}.`);
			}
			catch (guildError) {
				failures++;
				console.error(`Failed to deploy commands in guild ${guildId}:`, guildError);
			}
		}

		if (failures > 0) {
			console.error(`Command deployment completed with ${failures} guild failure(s).`);
			process.exit(1);
		}
	}
	catch (error) {
		console.error('Fatal error deploying commands:', error);
		process.exit(1);
	}
})();
