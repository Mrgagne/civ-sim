'use strict'

const { inspect } = require('node:util')
const mineflayer = require('mineflayer')
const { Movements, pathfinder } = require('mineflayer-pathfinder')

const host = process.env.MC_HOST || 'localhost'
const port = Number(process.env.MC_PORT || '25565')
const username = process.env.MC_USERNAME || 'CivSimBot'
const auth = process.env.MC_AUTH || 'offline'

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('MC_PORT must be an integer between 1 and 65535.')
}
if (auth !== 'offline' && auth !== 'microsoft') {
  throw new Error('MC_AUTH must be offline or microsoft.')
}
if (auth === 'microsoft' && !process.env.MC_USERNAME) {
  throw new Error('Set MC_USERNAME to the Microsoft account email.')
}

console.log(`Connecting to ${host}:${port} using ${auth} authentication.`)

const bot = mineflayer.createBot({
  host,
  port,
  username,
  auth,
  version: process.env.MC_VERSION || false,
  profilesFolder: '.minecraft-auth'
})

bot.loadPlugin(pathfinder)

bot.once('spawn', () => {
  const movements = new Movements(bot)
  movements.canDig = false
  movements.scafoldingBlocks = []
  bot.pathfinder.setMovements(movements)

  const { x, y, z } = bot.entity.position.floored()
  console.log(`${bot.username} joined Minecraft ${bot.version} at ${x}, ${y}, ${z}. Pathfinder is ready.`)
})

bot.on('kicked', reason => {
  process.exitCode = 1
  console.error('Kicked:', typeof reason === 'string' ? reason : inspect(reason, { depth: null }))
})

bot.on('error', error => {
  process.exitCode = 1
  console.error('Connection error:', error.message)
})

bot.on('end', reason => console.log(`Disconnected (${reason}).`))
