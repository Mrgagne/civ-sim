# Civ Sim

A Minecraft Java Edition project powered by Mineflayer and Mineflayer Pathfinder. The goal is to build a system that can eventually run a civilization in Minecraft. The first coordination experiment uses two bots sharing what they're working on.

## Bot skills

Bots stay idle until assigned a task. Each bot runs one task at a time and takes its queued tasks in order. Both bots can work at the same time.

Each bot chooses its own nearby target and claims it in a shared in-memory table before pathfinding. Claims are keyed by dimension and block coordinates. If a bot encounters a claim, it logs the owner and tries another target. The table releases unfinished claims when a bot gives up or disconnects. It remembers completed locations for the current run.

The `mineBlocks(bot, blockName, count)` skill searches loaded chunks within 64 blocks of the task's starting position and refreshes its candidates when it runs through a batch. After each server-confirmed break, it follows nearby matching drops and checks that they reached its inventory. It makes a final pass for missed drops nearby. The `collected` total measures the inventory increase across the whole task, including pickups between digs. If the bot finds no targets, its report names the block and search radius.

The bot skips the area within 16 horizontal blocks of world spawn by default. Set `avoidSpawnRadius` in `bot.js` to match your server's spawn protection radius, or to `0` to search around spawn.

The `explore(bot, direction, distance)` skill uses short waypoints to travel north, south, east, or west for the requested number of horizontal blocks. It reports progress in that direction and the coordinates where the bot stopped. A chief can use exploration to move a bot into new terrain, then assign another mining search from there.

When Pathfinder gets stuck walking to a mining target or exploring, the bot allows up to two replans within the movement timeout. The service log shows the bot's position, the next waypoint, and whether Pathfinder activated jump while trying to reach that waypoint.

Finished tasks include a `status` and a human-readable `detail`.

- `completed` means the bot reached the requested break count or exploration destination.
- `partial` means the bot made progress but stopped short.
- `failed` means the bot could not make progress or execution was interrupted by an error or disconnect.
- `died` means the bot died during execution. The bot resumes queued work after respawning.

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
explore CivSimBot north 64
help
```

The console reports when a task is queued, starts, and finishes, including the number of blocks mined and items collected. Use `status` to see whether a bot is searching, walking, digging, or collecting. Ctrl+C closes the console without disconnecting the bots. Stop the `npm start` process to disconnect the bots. Queued tasks and claims are stored in memory for the running process.

## JSON control

Run `npm run --silent control -- --json` for newline-delimited JSON on standard input and output. A local client can also connect directly to `.civ-sim/control.sock` and send either a JSON request or `json` followed by a newline as its first line. The text console and JSON clients share the same bot queues and block claims.

Send one request per line. Each request includes a string or integer `id` that the service echoes in its reply.

```jsonl
{"id":"list","method":"status"}
{"id":"submit","method":"mine","params":{"bot":"CivSimBot","block":"sand","count":2}}
{"id":"explore","method":"explore","params":{"bot":"CivSimBot2","direction":"north","distance":64}}
{"id":"lookup","method":"task.get","params":{"taskId":1}}
```

`status` lists ready bots, their active task and activity, and queued task IDs. Both `mine` and `explore` return the queued task and its server-assigned numeric `id`. Use that value as `taskId` for `task.get`. Tasks start with a `state` of `queued` or `running`. When they finish, `result` contains the terminal `status`, `detail`, and any measured results. The most recent 100 finished tasks are kept in memory until the service restarts.

Replies contain an `id` and either `result` or `error`. A client that stays connected also receives events such as `task.started`, `task.finished`, `task.failed`, and `task.died`. Events contain an `event` field and carry no request ID.

## Chief MCP adapter

Run the bot service with `npm start`. Configure a local MCP client to launch the adapter over standard input and output. For example, use this entry in a client that accepts an `mcpServers` configuration:

```json
{
  "mcpServers": {
    "civ-sim-chief": {
      "command": "node",
      "args": ["/absolute/path/to/civ-sim/chief-mcp.js"]
    }
  }
}
```

1. Call `get_civilization_state` to see which bots are online, what task each is assigned, and what is queued.
2. Call `delegate_mining_task` with a bot name, block name, and count, or `delegate_exploration_task` with a bot name, direction, and distance. Keep the returned `taskId`.
3. Call `get_task_report` with that `taskId` to check progress or read the finished task's `outcome.status` and `outcome.detail`. Use the outcome to choose the next task.

The adapter uses the same JSON socket as the terminal console. It presents the available workforce and task outcomes to the chief. The bots handle block selection, pathfinding, claims, and pickups.

## Run the chief experiment

Set `OLLAMA_URL` to the base URL of your Ollama server and `OLLAMA_MODEL` to a model with tool calling enabled. With the bot service running, use `npm run chief`.

Each launch starts with a hint to call `get_civilization_state`. The chief decides what to do after inspecting the state. It can delegate work to multiple bots and use reports to decide what to do next. The experiment allows up to four assignments in total, with one task in flight per bot. The run ends when the chief finishes or the experiment reaches its limit.

### Observe a chief run

`npm run chief` prints the live timeline with timestamps, task IDs, bot names, and collection results. It saves each run as a JSON Lines file in `.civ-sim/runs/`. Each record includes the run ID. Task records also include the task ID and whether this chief run assigned the work. The timeline includes bot activity observed during the run, including tasks submitted through the terminal.

```sh
npm run timeline -- list
npm run timeline -- latest
npm run timeline -- latest --follow
npm run timeline -- RUN_ID
```

Run `latest --follow` after the chief starts to watch from another terminal. It exits when the run records its final result. Use the ID from `list` to replay an earlier run. Times shown are UTC.
