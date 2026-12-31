# Civ Sim

A Minecraft Java Edition bot powered by Mineflayer and Mineflayer Pathfinder. It joins the server, logs its spawn coordinates, and waits in place with Pathfinder loaded.

## Run locally

Requires Node.js 22 or newer.

```sh
npm ci
cp .env.example .env
npm start
```

Set `MC_HOST` and `MC_PORT` in `.env` to match your server. Mineflayer detects the server version automatically. Set `MC_VERSION` to override it.

For a server running in offline mode, use `MC_AUTH=offline` and set `MC_USERNAME` to the bot's in-game name. For a server requiring Microsoft authentication, use `MC_AUTH=microsoft` and set `MC_USERNAME` to the email for an account that owns Minecraft Java Edition. Follow the device sign-in instructions on first launch. The login cache is stored locally in `.minecraft-auth/`.

A successful connection prints the bot's name, Minecraft version, and spawn coordinates. Keep the process running to keep the bot in the world. Use Ctrl+C to disconnect it.
