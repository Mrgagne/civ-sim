'use strict'

const { inspect } = require('node:util')
const { once } = require('node:events')
const { setTimeout: delay } = require('node:timers/promises')
const mineflayer = require('mineflayer')
const { Movements, pathfinder } = require('mineflayer-pathfinder')
const { createBlockClaims } = require('./block-claims')
const { mineBlocks } = require('./skills/mine-blocks')
const { explore } = require('./skills/explore')
const { startTaskConsole } = require('./task-console')

const avoidSpawnRadius = 16
const loginSpacingMs = 5000

const host = process.env.MC_HOST || 'localhost'
const port = Number(process.env.MC_PORT || '25565')
const username = process.env.MC_USERNAME || 'CivSimBot'
const auth = process.env.MC_AUTH || 'offline'
const secondUsername = process.env.MC_SECOND_USERNAME || (auth === 'offline' ? 'CivSimBot2' : '')
const usernames = secondUsername ? [username, secondUsername] : [username]

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('MC_PORT must be an integer between 1 and 65535.')
}
if (auth !== 'offline' && auth !== 'microsoft') {
  throw new Error('MC_AUTH must be offline or microsoft.')
}
if (auth === 'microsoft' && !process.env.MC_USERNAME) {
  throw new Error('Set MC_USERNAME to the Microsoft account email.')
}
if (secondUsername && username.toLowerCase() === secondUsername.toLowerCase()) {
  throw new Error('MC_USERNAME and MC_SECOND_USERNAME must identify different players.')
}
const claims = createBlockClaims()

function connectBot(username) {
  const label = auth === 'offline' ? username : 'Microsoft bot'
  const bot = mineflayer.createBot({
    host,
    port,
    username,
    auth,
    version: process.env.MC_VERSION || false,
    profilesFolder: '.minecraft-auth'
  })
  const connection = new AbortController()
  bot.loadPlugin(pathfinder)

  bot.on('kicked', reason => {
    process.exitCode = 1
    console.error(`[${bot.username || label}] Kicked:`, typeof reason === 'string' ? reason : inspect(reason, { depth: null }))
  })
  bot.on('error', error => {
    process.exitCode = 1
    console.error(`[${bot.username || label}] Connection error:`, error.message)
  })
  bot.once('end', reason => {
    connection.abort()
    bot.pathfinder?.setGoal(null)
    claims.releaseAll(bot)
    console.log(`[${bot.username || label}] Disconnected (${reason}).`)
  })

  const ready = once(bot, 'spawn', { signal: connection.signal })
  return { bot, ready, signal: connection.signal }
}

async function prepareBot({ bot, ready }) {
  await ready
  if (bot.registry.version['>=']('1.21') && bot.physics.playerHalfWidth === 0.3) {
    // Match the server's float player width so the bot stops outside block faces.
    bot.physics.playerHalfWidth = Math.fround(0.6) / 2
  }
  const movements = new Movements(bot)
  movements.canDig = false
  movements.scafoldingBlocks = []
  bot.pathfinder.setMovements(movements)

  const { x, y, z } = bot.entity.position.floored()
  console.log(`${bot.username} joined Minecraft ${bot.version} at ${x}, ${y}, ${z}. Pathfinder is ready.`)
  await bot.waitForChunksToLoad()
}

async function run() {
  const tasks = await startTaskConsole(({ bot, signal }, task, onProgress) => {
    if (task.skill === 'explore') {
      return explore(bot, task.direction, task.distance, { signal, onProgress })
    }
    return mineBlocks(bot, task.blockName, task.count, { avoidSpawnRadius, claims, signal, onProgress })
  })
  console.log(`Connecting to ${host}:${port} using ${auth} authentication. Open another terminal and run npm run control.`)

  const connections = new Set()
  const shutdown = new AbortController()
  function stop() {
    if (shutdown.signal.aborted) return
    shutdown.abort()
    tasks.close()
    for (const { bot, signal } of connections) {
      if (!signal.aborted) bot.quit()
    }
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)

  // Leave time between logins from the same address for servers that throttle them.
  const results = await Promise.allSettled(usernames.map(async (name, index) => {
    if (index > 0) await delay(loginSpacingMs * index, undefined, { signal: shutdown.signal })
    const connection = connectBot(name)
    connections.add(connection)
    await prepareBot(connection)
    tasks.register(connection.bot, connection.signal)
  }))
  for (const result of results) {
    if (result.status === 'rejected' && !shutdown.signal.aborted) {
      process.exitCode = 1
      console.error('Bot startup failed:', result.reason.message)
    }
  }
}

run().catch(error => {
  process.exitCode = 1
  console.error('Bot service could not start:', error.message)
})
