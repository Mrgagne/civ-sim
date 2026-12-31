# Civ Sim

A Minecraft Java Edition project powered by Mineflayer and Mineflayer Pathfinder. The goal is to build a system that can eventually run a civilization in Minecraft. The first coordination experiment uses two bots sharing what they're working on.

## Mining skill

Bots stay online and idle until a mining task is submitted. Each bot runs one task at a time and takes its queued tasks in order. Both bots can work at the same time, and each task searches from its bot's current position.

Each bot chooses its own nearby target and claims it in a shared in-memory table before pathfinding. Claims are keyed by dimension and block coordinates. If a bot encounters a claim, it logs the owner and tries another target. The table releases unfinished claims when a bot gives up or disconnects. It remembers completed locations for the current run.

The reusable `mineBlocks(bot, blockName, count)` skill looks for matching blocks in loaded chunks within 48 blocks of the bot and walks into reach as needed. After each server-confirmed break, it follows nearby matching drops and checks that they reached its inventory. It returns `mined` and `collected` totals and stops mining if the server doesn't confirm a dig.

The bot skips the area within 16 horizontal blocks of world spawn by default. Set `avoidSpawnRadius` in `bot.js` to match your server's spawn protection radius, or to `0` to search around spawn.

## Run locally

Requires Node.js 22 or newer.

```sh
npm ci
cp .env.example .env
npm start
```

Set `MC_HOST` and `MC_PORT` in `.env` to match your server. Mineflayer detects the server version automatically. Set `MC_VERSION` to override it.

For a server running in offline mode, use `MC_AUTH=offline`. The default bots are `CivSimBot` and `CivSimBot2`. Set `MC_USERNAME` and `MC_SECOND_USERNAME` to choose different names. For a server requiring Microsoft authentication, use `MC_AUTH=microsoft` and set the usernames to the emails of accounts that own Minecraft Java Edition. Only one bot joins if you omit `MC_SECOND_USERNAME` in Microsoft mode. Follow the device sign-in instructions on first launch. The login cache is stored locally in `.minecraft-auth/`.

In a second terminal in the same directory, run `npm run control` to give the online bots tasks. Type commands such as these into the console:

```text
status
mine CivSimBot sand 2
mine CivSimBot2 dirt 1
help
```

The console reports when a task is queued, starts, and finishes, including the number of blocks mined and items collected. Ctrl+C closes the console without disconnecting the bots. Stop the `npm start` process to disconnect the bots. Queued tasks and claims are stored in memory for the running process.
