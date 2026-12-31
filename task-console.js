'use strict'

const { mkdirSync } = require('node:fs')
const { once } = require('node:events')
const { createServer } = require('node:net')
const { join } = require('node:path')
const { createInterface } = require('node:readline')

const controlDirectory = join(__dirname, '.civ-sim')
const controlSocket = join(controlDirectory, 'control.sock')
const help = 'Commands: mine <bot> <block> <count>, status, help'
const taskHistoryLimit = 100

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isRequestId(value) {
  return typeof value === 'string' || Number.isSafeInteger(value)
}

async function startTaskConsole(executeMining) {
  const bots = new Map()
  const activeTasks = new Map()
  const finishedTasks = new Map()
  const clients = new Set()
  let nextTaskId = 1

  function report(message, event) {
    if (message) console.log(message)
    const json = `${JSON.stringify(event)}\n`
    for (const { socket, mode } of clients) {
      if (mode === 'text' && message) socket.write(`${message}\n`)
      if (mode === 'json') socket.write(json)
    }
  }

  function finishTask(task, state, details = {}) {
    Object.assign(task, details, { state })
    delete task.activity
    activeTasks.delete(task.id)
    finishedTasks.set(task.id, task)
    if (finishedTasks.size > taskHistoryLimit) {
      finishedTasks.delete(finishedTasks.keys().next().value)
    }
  }

  async function runQueue(state) {
    if (state.running) return
    while (state.queue.length > 0 && !state.signal.aborted) {
      const task = state.queue.shift()
      state.running = task
      task.state = 'running'
      task.activity = 'looking for targets'
      const label = `[Task ${task.id} · ${task.bot}]`
      report(`${label} Mining ${task.count} ${task.blockName}.`, { event: 'task.started', task })
      try {
        const onProgress = activity => {
          if (task.state !== 'running' || task.activity === activity) return
          task.activity = activity
          report(null, { event: 'task.progress', task })
        }
        const result = await executeMining(state, task, onProgress)
        if (!state.signal.aborted) {
          const { mined, collected, stopReason } = result
          finishTask(task, mined === task.count ? 'completed' : 'partial', { result })
          const detail = stopReason ? ` ${stopReason}` : ''
          report(`${label} Mined ${mined}/${task.count} ${task.blockName} and collected ${collected} item(s).${detail}`, {
            event: 'task.finished', task
          })
        }
      } catch (error) {
        if (!state.signal.aborted) {
          finishTask(task, 'failed', { error: { code: 'mining_failed', message: error.message } })
          report(`${label} Failed: ${error.message}`, { event: 'task.failed', task })
        }
      } finally {
        state.running = null
      }
    }
  }

  function botStatus() {
    return Array.from(bots.values(), ({ bot, running, queue }) => ({
      name: bot.username,
      state: running ? 'working' : 'idle',
      activeTask: running,
      queuedTaskIds: queue.map(task => task.id)
    }))
  }

  function dispatch(method, params, respond) {
    function fail(code, message) {
      respond({ error: { code, message } })
    }

    switch (method) {
      case 'status':
        return respond({ result: { bots: botStatus() } })
      case 'task.get': {
        if (!Number.isSafeInteger(params.taskId) || params.taskId < 1) {
          return fail('invalid_params', 'taskId must be a positive whole number.')
        }
        const task = activeTasks.get(params.taskId) || finishedTasks.get(params.taskId)
        if (!task) return fail('task_not_found', `Task ${params.taskId} was not found.`)
        return respond({ result: { task } })
      }
      case 'mine': {
        const { bot: name, block: blockName, count, runId } = params
        if (typeof name !== 'string' || !name.trim() || typeof blockName !== 'string' || !blockName.trim() ||
            !Number.isSafeInteger(count) || count < 1) {
          return fail('invalid_params', 'Provide bot and block names and a positive whole-number count.')
        }
        if (runId !== undefined && (typeof runId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(runId))) {
          return fail('invalid_params', 'Invalid chief run ID.')
        }
        const state = bots.get(name.toLowerCase())
        if (!state) return fail('bot_unavailable', `Bot ${name} is not ready. Use status to list ready bots.`)
        if (!state.bot.registry.blocksByName[blockName]?.diggable) {
          return fail('unknown_block', `Unknown or unmineable block: ${blockName}`)
        }

        const task = { id: nextTaskId++, bot: state.bot.username, blockName, count, state: 'queued' }
        if (runId !== undefined) task.runId = runId
        activeTasks.set(task.id, task)
        state.queue.push(task)
        respond({ result: { task } })
        report(`[Task ${task.id} · ${task.bot}] Queued ${count} ${blockName}.`, { event: 'task.queued', task })
        void runQueue(state)
        return
      }
      default:
        return fail('unknown_method', `Unknown method: ${method}`)
    }
  }

  function handleText(line, reply) {
    const [command, name, block, quantity, ...extra] = line.split(/\s+/)
    if (command === 'help') return reply(help)
    if (command === 'status') {
      return dispatch('status', {}, ({ result }) => {
        if (result.bots.length === 0) return reply('No bots are ready yet.')
        for (const { name, activeTask, queuedTaskIds } of result.bots) {
          const activity = activeTask ? `task ${activeTask.id}, ${activeTask.activity}` : 'idle'
          reply(`${name}: ${activity}, ${queuedTaskIds.length} queued.`)
        }
      })
    }
    if (command !== 'mine') return reply(`Unknown command. ${help}`)
    if (!name || !block || !/^\d+$/.test(quantity || '') || extra.length) {
      return reply('Usage: mine <bot> <block> <positive whole number>')
    }
    dispatch('mine', { bot: name, block, count: Number(quantity) }, ({ error }) => {
      if (error) reply(error.message)
    })
  }

  function handleJson(line, reply) {
    let request
    try {
      request = JSON.parse(line)
    } catch {
      return reply(JSON.stringify({ id: null, error: { code: 'invalid_json', message: 'Invalid JSON.' } }))
    }

    const id = isRequestId(request?.id) ? request.id : null
    const params = request?.params === undefined ? {} : request.params
    if (!isObject(request) || id === null || typeof request.method !== 'string' || !isObject(params)) {
      return reply(JSON.stringify({
        id, error: { code: 'invalid_request', message: 'Provide an id, a method, and an optional params object.' }
      }))
    }
    dispatch(request.method, params, response => reply(JSON.stringify({ id, ...response })))
  }

  const server = createServer(socket => {
    const client = { socket, mode: null }
    clients.add(client)
    const input = createInterface({ input: socket, crlfDelay: Infinity })
    socket.on('error', () => socket.destroy())
    input.on('error', () => socket.destroy())
    socket.once('close', () => {
      clients.delete(client)
      input.close()
    })
    const reply = message => socket.write(`${message}\n`)
    input.on('line', raw => {
      const line = raw.trim()
      if (!line) return
      if (!client.mode) {
        if (line === 'json') {
          client.mode = 'json'
          return
        }
        client.mode = line.startsWith('{') ? 'json' : 'text'
      }
      if (client.mode === 'json') handleJson(line, reply)
      else handleText(line, reply)
    })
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
        const canceled = state.queue.splice(0)
        if (state.running) canceled.unshift(state.running)
        for (const task of canceled) {
          finishTask(task, 'canceled', { error: { code: 'bot_disconnected', message: 'The bot disconnected.' } })
          report(`[Task ${task.id} · ${task.bot}] Canceled because the bot disconnected.`, { event: 'task.canceled', task })
        }
        report(`[${bot.username}] Offline. Canceled ${canceled.length} task(s).`, {
          event: 'bot.offline', bot: bot.username, canceledTasks: canceled.length
        })
      }, { once: true })
      report(`[${bot.username}] Ready for mining tasks.`, { event: 'bot.ready', bot: bot.username })
    },
    close() {
      server.close()
      for (const { socket } of clients) socket.destroy()
    }
  }
}

module.exports = { controlSocket, startTaskConsole }
