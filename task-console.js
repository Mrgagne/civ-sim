'use strict'

const { mkdirSync } = require('node:fs')
const { once } = require('node:events')
const { createServer } = require('node:net')
const { join } = require('node:path')
const { createInterface } = require('node:readline')

const controlDirectory = join(__dirname, '.civ-sim')
const controlSocket = join(controlDirectory, 'control.sock')
const help = 'Commands: mine <bot> <block> <count>, status, help'

async function startTaskConsole(executeMining) {
  const bots = new Map()
  const clients = new Set()
  let nextTaskId = 1

  function report(message) {
    console.log(message)
    for (const client of clients) client.write(`${message}\n`)
  }

  async function runQueue(state) {
    if (state.running) return
    while (state.queue.length > 0 && !state.signal.aborted) {
      const task = state.queue.shift()
      state.running = task
      const label = `[Task ${task.id} · ${state.bot.username}]`
      report(`${label} Mining ${task.count} ${task.blockName}.`)
      try {
        const { mined, collected } = await executeMining(state, task)
        if (!state.signal.aborted) {
          report(`${label} Mined ${mined}/${task.count} ${task.blockName} and collected ${collected} item(s).`)
        }
      } catch (error) {
        if (!state.signal.aborted) report(`${label} Failed: ${error.message}`)
      } finally {
        state.running = null
      }
    }
  }

  function handleCommand(line, reply) {
    const [command, name, blockName, quantity, ...extra] = line.trim().split(/\s+/)
    if (!command) return
    if (command === 'help') return reply(help)
    if (command === 'status') {
      if (bots.size === 0) return reply('No bots are ready yet.')
      for (const { bot, running, queue } of bots.values()) {
        const activity = running ? `working on task ${running.id}` : 'idle'
        reply(`${bot.username}: ${activity}, ${queue.length} queued.`)
      }
      return
    }
    if (command !== 'mine') return reply(`Unknown command. ${help}`)

    const count = Number(quantity)
    if (!name || !blockName || !/^\d+$/.test(quantity || '') || !Number.isSafeInteger(count) || count < 1 || extra.length) {
      return reply('Usage: mine <bot> <block> <positive whole number>')
    }
    const state = bots.get(name.toLowerCase())
    if (!state) return reply(`Bot ${name} is not ready. Use status to list ready bots.`)
    if (!state.bot.registry.blocksByName[blockName]?.diggable) {
      return reply(`Unknown or unmineable block: ${blockName}`)
    }

    const task = { id: nextTaskId++, blockName, count }
    state.queue.push(task)
    report(`[Task ${task.id} · ${state.bot.username}] Queued ${count} ${blockName}.`)
    void runQueue(state)
  }

  const server = createServer(socket => {
    clients.add(socket)
    const input = createInterface({ input: socket, crlfDelay: Infinity })
    socket.on('error', () => socket.destroy())
    input.on('error', () => socket.destroy())
    socket.once('close', () => {
      clients.delete(socket)
      input.close()
    })
    const reply = message => socket.write(`${message}\n`)
    input.on('line', line => handleCommand(line, reply))
    reply(help)
  })
  mkdirSync(controlDirectory, { recursive: true, mode: 0o700 })
  server.listen(controlSocket)
  await once(server, 'listening')

  return {
    register(bot, signal) {
      if (signal.aborted) return
      const name = bot.username.toLowerCase()
      const state = { bot, signal, queue: [], running: null }
      bots.set(name, state)
      signal.addEventListener('abort', () => {
        bots.delete(name)
        const canceled = state.queue.length + Number(Boolean(state.running))
        state.queue.length = 0
        report(`[${bot.username}] Offline. Canceled ${canceled} task(s).`)
      }, { once: true })
      report(`[${bot.username}] Ready for mining tasks.`)
    },
    close() {
      server.close()
      for (const client of clients) client.destroy()
    }
  }
}

module.exports = { controlSocket, startTaskConsole }
