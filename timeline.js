'use strict'

const { randomUUID } = require('node:crypto')
const { closeSync, existsSync, mkdirSync, openSync, readdirSync, writeSync } = require('node:fs')
const { open } = require('node:fs/promises')
const { createConnection } = require('node:net')
const { join } = require('node:path')
const { createInterface } = require('node:readline')
const { StringDecoder } = require('node:string_decoder')
const { setTimeout: delay } = require('node:timers/promises')
const { controlSocket } = require('./task-console')

const runsDirectory = join(__dirname, '.civ-sim', 'runs')

function printEvent({ timestamp, taskId, bot, message }) {
  const task = taskId ? ` [Task ${taskId}]` : ''
  const worker = bot ? ` [${bot}]` : ''
  console.log(`${timestamp.slice(11, 23)}${task}${worker} ${message}`)
}

function createTimeline() {
  const startedAt = new Date().toISOString().replace(/[:.]/g, '-')
  const runId = `${startedAt}_${randomUUID().slice(0, 8)}`
  mkdirSync(runsDirectory, { recursive: true, mode: 0o700 })
  const filePath = join(runsDirectory, `${runId}.jsonl`)
  const file = openSync(filePath, 'wx', 0o600)
  const recordedAssignments = new Set()

  function record(event, message, details = {}) {
    const entry = { timestamp: new Date().toISOString(), runId, event, message, ...details }
    writeSync(file, `${JSON.stringify(entry)}\n`)
    printEvent(entry)
  }

  return {
    runId,
    filePath,
    record,
    recordAssignment({ taskId, bot, block, count }) {
      if (recordedAssignments.has(taskId)) return
      record('chief.assigned', `Chief assigned ${count} ${block}.`, {
        taskId, bot, assignedByChief: true, objective: { block, count }
      })
      recordedAssignments.add(taskId)
    },
    close() {
      closeSync(file)
    }
  }
}

function recordBotEvent(timeline, { event, task, bot }) {
  if (event === 'bot.ready') return timeline.record(event, 'Ready for tasks.', { bot })
  if (event === 'bot.offline') return timeline.record(event, 'Disconnected.', { bot })
  if (!task) return

  const assignedByChief = task.runId === timeline.runId
  const details = { taskId: task.id, bot: task.bot, assignedByChief, task }
  switch (event) {
    case 'task.queued':
      if (assignedByChief) {
        return timeline.recordAssignment({ taskId: task.id, bot: task.bot, block: task.blockName, count: task.count })
      }
      return timeline.record(event, `Queued ${task.count} ${task.blockName} outside this chief run.`, details)
    case 'task.started':
    case 'task.progress':
      return timeline.record(event, `${task.activity}.`, details)
    case 'task.finished': {
      const { mined, collected, stopReason } = task.result
      const reason = stopReason ? ` ${stopReason}` : ''
      return timeline.record(event, `Mined ${mined}/${task.count} ${task.blockName}. Collected ${collected}.${reason}`, details)
    }
    case 'task.failed':
    case 'task.canceled':
      return timeline.record(event, `${task.state}. ${task.error.message}`, details)
  }
}

function observeBots(timeline) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(controlSocket)
    const input = createInterface({ input: socket, crlfDelay: Infinity })
    let ready = false
    let stopped = false
    const timeout = setTimeout(() => fail('Timed out connecting to the bot activity stream.'), 5000)

    function close() {
      stopped = true
      clearTimeout(timeout)
      input.close()
      socket.destroy()
    }

    function fail(message) {
      if (stopped) return
      close()
      if (ready) timeline.record('observer.disconnected', message)
      else reject(new Error(message))
    }

    socket.once('connect', () => socket.write(`${JSON.stringify({ id: 'timeline', method: 'status' })}\n`))
    socket.on('error', error => fail(`Bot activity stream error. ${error.message}`))
    socket.once('close', () => fail('Bot activity stream disconnected.'))
    input.on('error', error => fail(`Bot activity stream error. ${error.message}`))
    input.on('line', line => {
      if (stopped) return
      let message
      try {
        message = JSON.parse(line)
      } catch {
        return fail('Bot activity stream returned invalid JSON.')
      }
      if (message.id === 'timeline') {
        if (!message.result?.bots) return fail('Bot activity stream did not return a bot roster.')
        ready = true
        clearTimeout(timeout)
        for (const { name, activeTask, queuedTaskIds } of message.result.bots) {
          const activity = activeTask?.activity || 'idle'
          timeline.record('bot.snapshot', `${activity}. ${queuedTaskIds.length} queued.`, {
            bot: name, taskId: activeTask?.id, queuedTaskIds
          })
        }
        resolve(close)
        return
      }
      if (ready && message.event) recordBotEvent(timeline, message)
    })
  })
}

async function replay(filePath, follow) {
  const file = await open(filePath, 'r')
  const decoder = new StringDecoder('utf8')
  const buffer = Buffer.alloc(8192)
  let remainder = ''
  try {
    while (true) {
      const { bytesRead } = await file.read(buffer)
      if (bytesRead === 0) {
        if (!follow) return
        await delay(250)
        continue
      }
      const lines = (remainder + decoder.write(buffer.subarray(0, bytesRead))).split('\n')
      remainder = lines.pop()
      for (const line of lines) {
        const entry = JSON.parse(line)
        printEvent(entry)
        if (follow && (entry.event === 'run.completed' || entry.event === 'run.stopped')) return
      }
    }
  } finally {
    await file.close()
  }
}

async function main([selection = 'latest', flag, ...extra]) {
  if (extra.length || (flag && flag !== '--follow') || !/^[a-zA-Z0-9_-]{1,80}$/.test(selection)) {
    throw new Error('Usage: npm run timeline -- [list | latest | RUN_ID] [--follow]')
  }
  const runs = existsSync(runsDirectory) ? readdirSync(runsDirectory) : []
  const ids = runs.filter(file => file.endsWith('.jsonl')).map(file => file.slice(0, -6)).sort().reverse()
  if (!ids.length) {
    console.log('No saved chief runs. Run npm run chief to start one.')
    return
  }
  if (selection === 'list') {
    console.log(ids.join('\n'))
    return
  }
  const runId = selection === 'latest' ? ids[0] : selection
  if (!ids.includes(runId)) throw new Error(`No saved run with ID ${runId}.`)
  console.log(`Chief run ${runId} (UTC)`)
  await replay(join(runsDirectory, `${runId}.jsonl`), flag === '--follow')
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(error => {
    process.exitCode = 1
    console.error(error.message)
  })
}

module.exports = { createTimeline, observeBots }
