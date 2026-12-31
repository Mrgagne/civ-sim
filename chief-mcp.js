'use strict'

const { createConnection } = require('node:net')
const { createInterface } = require('node:readline')
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js')
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js')
const { z } = require('zod')
const { controlSocket } = require('./task-console')

function requestBotService(method, params = {}) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(controlSocket)
    const input = createInterface({ input: socket, crlfDelay: Infinity })
    let sent = false
    let settled = false
    const timeout = setTimeout(() => finish(connectionError('Timed out waiting for the bot service.')), 5000)

    function connectionError(message) {
      if (sent && method === 'mine') {
        return new Error(`${message} The task may have been queued. Check the civilization state before submitting it again.`)
      }
      return new Error(message)
    }

    function finish(error, result) {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      input.close()
      socket.destroy()
      if (error) reject(error)
      else resolve(result)
    }

    socket.once('connect', () => {
      sent = true
      socket.write(`${JSON.stringify({ id: 1, method, params })}\n`)
    })
    socket.on('error', () => finish(connectionError('Could not reach the bot service. Check that npm start is running.')))
    socket.once('close', () => finish(connectionError('The bot service closed the connection before replying.')))
    input.on('error', error => finish(connectionError(error.message)))
    input.on('line', line => {
      let response
      try {
        response = JSON.parse(line)
      } catch {
        return finish(connectionError('The bot service returned an invalid JSON reply.'))
      }
      if (response?.id !== 1) return
      if (response.error) return finish(new Error(response.error.message))
      if (!response.result) return finish(connectionError('The bot service reply had no result.'))
      finish(null, response.result)
    })
  })
}

const taskId = z.int().positive()
const taskReport = z.object({
  taskId,
  bot: z.string(),
  objective: z.object({ block: z.string(), count: z.int().positive() }),
  state: z.enum(['queued', 'running', 'completed', 'partial', 'failed', 'canceled']),
  outcome: z.object({
    mined: z.int().nonnegative(),
    collected: z.int().nonnegative(),
    reason: z.string().optional()
  }).optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional()
})

function summarizeTask(task) {
  const report = {
    taskId: task.id,
    bot: task.bot,
    objective: { block: task.blockName, count: task.count },
    state: task.state
  }
  let text = `Task ${task.id} is ${task.state}. ${task.bot} was assigned to mine ${task.count} ${task.blockName}.`
  if (task.result) {
    const { mined, collected, stopReason } = task.result
    report.outcome = { mined, collected }
    text += ` Mined ${mined} of ${task.count} and collected ${collected} item(s).`
    if (stopReason) {
      report.outcome.reason = stopReason
      text += ` ${stopReason}`
    }
  }
  if (task.error) {
    report.error = task.error
    text += ` ${task.error.message}`
  }
  return { content: [{ type: 'text', text }], structuredContent: report }
}

const server = new McpServer({ name: 'civ-sim-chief', version: '0.1.0' })

server.registerTool('get_civilization_state', {
  description: 'See the available Minecraft bots and their workload before delegating a task.',
  inputSchema: z.object({}),
  outputSchema: z.object({
    bots: z.array(z.object({
      name: z.string(),
      state: z.enum(['idle', 'working']),
      activeTaskId: taskId.nullable(),
      queuedTaskIds: z.array(taskId)
    }))
  }),
  annotations: { readOnlyHint: true }
}, async () => {
  const { bots } = await requestBotService('status')
  const workforce = bots.map(({ name, state, activeTask, queuedTaskIds }) => ({
    name, state, activeTaskId: activeTask?.id ?? null, queuedTaskIds
  }))
  const text = workforce.length
    ? workforce.map(bot => `${bot.name} is ${bot.state} with ${bot.queuedTaskIds.length} task(s) queued.`).join('\n')
    : 'No bots are ready.'
  return { content: [{ type: 'text', text }], structuredContent: { bots: workforce } }
})

server.registerTool('delegate_mining_task', {
  description: 'Assign a bot a block type and break count. Returns a task ID to check later. The bot chooses targets and attempts to collect the drops.',
  inputSchema: z.object({
    bot: z.string().trim().min(1).describe('A bot name from get_civilization_state.'),
    block: z.string().trim().min(1).describe('A Minecraft block name such as sand or dirt.'),
    count: z.int().positive().describe('How many blocks to break.')
  }),
  outputSchema: taskReport
}, async params => {
  const { task } = await requestBotService('mine', { ...params, runId: process.env.CIV_SIM_RUN_ID })
  return summarizeTask(task)
})

server.registerTool('get_task_report', {
  description: 'Check whether an assigned task is queued, running, or finished, and see its verified mined and collected totals when available.',
  inputSchema: z.object({ taskId: taskId.describe('The ID returned by delegate_mining_task.') }),
  outputSchema: taskReport,
  annotations: { readOnlyHint: true }
}, async params => {
  const { task } = await requestBotService('task.get', params)
  return summarizeTask(task)
})

server.connect(new StdioServerTransport()).catch(error => {
  process.exitCode = 1
  console.error(`Chief MCP server could not start: ${error.message}`)
})
