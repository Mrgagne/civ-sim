'use strict'

const { mkdirSync } = require('node:fs')
const { once } = require('node:events')
const { createServer } = require('node:net')
const { join } = require('node:path')
const { createInterface } = require('node:readline')
const { directions, taskStatuses, taskObjective, describeObjective } = require('./task-types')

const controlDirectory = join(__dirname, '.civ-sim')
const controlSocket = join(controlDirectory, 'control.sock')
const help = 'Commands: mine <bot> <block> <count>, explore <bot> <north|south|east|west> <distance>, status, help'
const taskHistoryLimit = 100

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isRequestId(value) {
  return typeof value === 'string' || Number.isSafeInteger(value)
}

async function startTaskConsole(executeTask) {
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

  function finishTask(task, result, code) {
    if (!activeTasks.delete(task.id)) return
    task.state = result.status
    task.result = result
    if (code) task.error = { code, message: result.detail }
    delete task.activity
    finishedTasks.set(task.id, task)
    if (finishedTasks.size > taskHistoryLimit) {
      finishedTasks.delete(finishedTasks.keys().next().value)
    }
    const event = { failed: 'task.failed', died: 'task.died' }[result.status] || 'task.finished'
    report(`[Task ${task.id} · ${task.bot}] ${result.status}. ${result.detail}`, { event, task })
  }

  async function runQueue(state) {
    if (state.running) return
    while (state.queue.length > 0 && state.alive && !state.signal.aborted) {
      const task = state.queue.shift()
      const execution = new AbortController()
      state.running = task
      state.execution = execution
      task.state = 'running'
      task.activity = task.skill === 'explore' ? 'planning a route' : 'looking for targets'
      const label = `[Task ${task.id} · ${task.bot}]`
      report(`${label} Started to ${describeObjective(taskObjective(task))}.`, { event: 'task.started', task })
      try {
        const onProgress = activity => {
          if (task.state !== 'running' || task.activity === activity) return
          task.activity = activity
          report(null, { event: 'task.progress', task })
        }
        const result = await executeTask({ bot: state.bot, signal: execution.signal }, task, onProgress)
        if (!taskStatuses.includes(result?.status) || typeof result.detail !== 'string' || !result.detail.trim()) {
          throw new Error('The skill did not return a task status and detail.')
        }
        finishTask(task, result)
      } catch (error) {
        finishTask(task, { status: 'failed', detail: error?.message || String(error) }, `${task.skill}_failed`)
      } finally {
        state.running = null
        state.execution = null
      }
    }
  }

  function botStatus() {
    return Array.from(bots.values()).filter(({ alive }) => alive).map(({ bot, running, queue }) => ({
      name: bot.username,
      state: running ? 'working' : 'idle',
      activeTask: running?.state === 'running' ? running : null,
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
      case 'mine':
      case 'explore': {
        const { bot: name, block: blockName, count, direction, distance, runId } = params
        if (typeof name !== 'string' || !name.trim()) {
          return fail('invalid_params', 'Provide a bot name.')
        }
        if (method === 'mine' && (typeof blockName !== 'string' || !blockName.trim() ||
            !Number.isSafeInteger(count) || count < 1)) {
          return fail('invalid_params', 'Provide a block name and a positive whole-number count.')
        }
        if (method === 'explore' && (typeof direction !== 'string' || !Object.hasOwn(directions, direction) ||
            !Number.isSafeInteger(distance) || distance < 1)) {
          return fail('invalid_params', 'Provide north, south, east, or west and a positive whole-number distance.')
        }
        if (runId !== undefined && (typeof runId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(runId))) {
          return fail('invalid_params', 'Invalid chief run ID.')
        }
        const state = bots.get(name.toLowerCase())
        if (!state?.alive) return fail('bot_unavailable', `Bot ${name} is not ready. Use status to list ready bots.`)
        if (method === 'mine' && !state.bot.registry.blocksByName[blockName]?.diggable) {
          return fail('unknown_block', `Unknown or unmineable block: ${blockName}`)
        }

        const objective = method === 'mine' ? { blockName, count } : { direction, distance }
        const task = { id: nextTaskId++, bot: state.bot.username, skill: method, ...objective, state: 'queued' }
        if (runId !== undefined) task.runId = runId
        activeTasks.set(task.id, task)
        state.queue.push(task)
        respond({ result: { task } })
        report(`[Task ${task.id} · ${task.bot}] Queued to ${describeObjective(taskObjective(task))}.`, { event: 'task.queued', task })
        void runQueue(state)
        return
      }
      default:
        return fail('unknown_method', `Unknown method: ${method}`)
    }
  }

  function handleText(line, reply) {
    const [command, name, target, quantity, ...extra] = line.split(/\s+/)
    if (command === 'help') return reply(help)
    if (command === 'status') {
      return dispatch('status', {}, ({ result }) => {
        if (result.bots.length === 0) return reply('No bots are ready yet.')
        for (const { name, state, activeTask, queuedTaskIds } of result.bots) {
          const activity = activeTask ? `task ${activeTask.id}, ${activeTask.activity}` : state
          reply(`${name}: ${activity}, ${queuedTaskIds.length} queued.`)
        }
      })
    }
    if (command !== 'mine' && command !== 'explore') return reply(`Unknown command. ${help}`)
    if (!name || !target || !/^\d+$/.test(quantity || '') || extra.length) {
      return reply(help)
    }
    const objective = command === 'mine'
      ? { block: target, count: Number(quantity) }
      : { direction: target, distance: Number(quantity) }
    dispatch(command, { bot: name, ...objective }, ({ error }) => {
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
      const state = { bot, signal, alive: bot.isAlive !== false, queue: [], running: null, execution: null }
      bots.set(name, state)
      function onDeath() {
        state.alive = false
        if (state.running?.state === 'running') {
          finishTask(state.running, { status: 'died', detail: `The bot died while ${state.running.activity}.` })
          state.execution.abort()
        }
      }
      function onSpawn() {
        if (state.alive) return
        state.alive = true
        report(`[${bot.username}] Respawned and ready for tasks.`, { event: 'bot.ready', bot: bot.username })
        void runQueue(state)
      }
      bot.on('death', onDeath)
      bot.on('spawn', onSpawn)
      signal.addEventListener('abort', () => {
        bots.delete(name)
        bot.off('death', onDeath)
        bot.off('spawn', onSpawn)
        const queued = state.queue.splice(0)
        if (state.running?.state === 'running') {
          finishTask(state.running, { status: 'failed', detail: 'The bot disconnected during the task.' }, 'bot_disconnected')
        }
        state.execution?.abort()
        for (const task of queued) {
          finishTask(task, { status: 'failed', detail: 'The bot disconnected before starting the task.' }, 'bot_disconnected')
        }
        report(`[${bot.username}] Offline.`, { event: 'bot.offline', bot: bot.username })
      }, { once: true })
      if (state.alive) report(`[${bot.username}] Ready for tasks.`, { event: 'bot.ready', bot: bot.username })
    },
    close() {
      server.close()
      for (const { socket } of clients) socket.destroy()
    }
  }
}

module.exports = { controlSocket, startTaskConsole }
