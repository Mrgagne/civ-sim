'use strict'

const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js')
const { createTimeline, observeBots } = require('./timeline')
const { directions } = require('./task-types')

const startingHint = 'Start by using get_civilization_state to see what is happening.'
const maxModelTurns = 12
const maxTasks = 4
const taskReportTimeoutMs = 150000
const pendingStates = new Set(['queued', 'running'])
const assignmentTools = new Set(['delegate_mining_task', 'delegate_exploration_task'])

const systemPrompt = [
  'You are the chief of a small Minecraft civilization.',
  'Decide what work would help the civilization based on its state and task reports.',
  'Use get_civilization_state to see the bots and their workload.',
  'Use delegate_mining_task to assign mining work to a bot.',
  'Use delegate_exploration_task to move a bot in a cardinal direction, such as when a search finds no targets.',
  'Use get_task_report to check the status and outcome of an assignment.',
  'Use each outcome status and detail to decide the next step.',
  'Briefly report the outcome when you have finished or progress is blocked.'
].join(' ')

async function callTool(client, name, args = {}) {
  const response = await client.callTool({ name, arguments: args })
  if (response.isError || !response.structuredContent) {
    const detail = response.content.find(item => item.type === 'text')?.text
    throw new Error(`${name} failed. ${detail || 'No structured result was returned.'}`)
  }
  return response.structuredContent
}

async function askChief(url, model, messages, tools, signal) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, think: false, stream: false, messages, tools, options: { temperature: 0 } }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(60000)])
  })
  if (!response.ok) throw new Error(`Ollama returned HTTP ${response.status}. ${await response.text()}`)
  const { message } = await response.json()
  if (message?.role !== 'assistant') throw new Error('Ollama did not return an assistant message.')
  return message
}

function toolMessage(name, result) {
  return { role: 'tool', tool_name: name, content: JSON.stringify(result) }
}

async function runChief(client, url, model, timeline, signal) {
  const { tools: availableTools } = await client.listTools()
  const tools = availableTools.map(({ name, description, inputSchema }) => ({
    type: 'function', function: { name, description, parameters: inputSchema }
  }))
  const pending = new Map()
  let assignedTasks = 0

  function progress() {
    const inFlight = Array.from(pending.values(), ({ task }) => ({
      taskId: task.taskId, bot: task.bot, objective: task.objective
    }))
    return { inFlight }
  }

  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: startingHint }
  ]

  function publishReports(reports) {
    if (reports.length > 0) {
      messages.push({ role: 'user', content: JSON.stringify({ reports, progress: progress() }) })
    }
  }

  async function readReports(waitFor) {
    if (waitFor !== undefined && pending.size > 0) {
      const taskIds = [...pending.keys()]
      const target = waitFor === 'any' ? taskIds : [waitFor]
      timeline.record('chief.waiting', `Chief is waiting for reports from task(s) ${target.join(', ')}.`, { taskIds: target })
    }

    const finished = []
    while (pending.size > 0) {
      signal.throwIfAborted()
      const reports = await Promise.all([...pending.keys()].map(taskId => callTool(client, 'get_task_report', { taskId })))
      for (const report of reports) {
        const { taskId } = report
        if (pendingStates.has(report.state)) {
          if (performance.now() >= pending.get(taskId).deadline) {
            throw new Error(`Task ${taskId} is still pending. Check its report before submitting more work.`)
          }
          continue
        }
        pending.delete(taskId)
        finished.push(report)
        timeline.record('chief.report', `Chief received the task report. ${report.outcome.status}. ${report.outcome.detail}`, {
          taskId, bot: report.bot, report
        })
      }
      if (waitFor === undefined || (waitFor === 'any' ? finished.length > 0 : !pending.has(waitFor)) || pending.size === 0) break
      await delay(1000, undefined, { signal })
    }
    return finished
  }

  async function delegate(tool, args) {
    const { inFlight } = progress()
    if (assignedTasks >= maxTasks) return { error: 'The run has reached its task limit.' }
    if (typeof args?.bot !== 'string' || !args.bot.trim()) return { error: 'Provide a bot name.' }
    if (tool === 'delegate_mining_task' && (
      typeof args.block !== 'string' || !args.block.trim() ||
      !Number.isSafeInteger(args.count) || args.count < 1
    )) {
      return { error: 'Provide a block name and a positive whole-number count.' }
    }
    if (tool === 'delegate_exploration_task' && (
      typeof args.direction !== 'string' || !Object.hasOwn(directions, args.direction) ||
      !Number.isSafeInteger(args.distance) || args.distance < 1
    )) {
      return { error: 'Provide a cardinal direction and a positive whole-number distance.' }
    }
    const bot = args.bot.trim().toLowerCase()
    if (inFlight.some(task => task.bot.toLowerCase() === bot)) {
      return { error: `${args.bot} already has a task in this run. Choose a different bot or wait for its report.` }
    }

    signal.throwIfAborted()
    let task
    try {
      task = await callTool(client, tool, args)
    } catch (error) {
      return { error: error.message }
    }
    pending.set(task.taskId, { task, deadline: performance.now() + taskReportTimeoutMs })
    assignedTasks++
    timeline.recordAssignment(task)
    return { task }
  }

  for (let turn = 0; turn < maxModelTurns; turn++) {
    signal.throwIfAborted()
    publishReports(await readReports())
    if (assignedTasks >= maxTasks) break
    timeline.record('chief.deciding', 'Chief is deciding what to do next.', progress())
    const message = await askChief(url, model, messages, tools, signal)
    messages.push(message)
    if (message.content?.trim()) timeline.record('chief.message', `Chief says: ${message.content.trim()}`)
    const calls = message.tool_calls || []
    if (!calls.length) {
      if (pending.size > 0) {
        publishReports(await readReports('any'))
        continue
      }
      timeline.record('run.completed', `Chief finished after assigning ${assignedTasks} task(s).`, { assignedTasks, reason: 'chief_finished' })
      return
    }

    const reports = await readReports()
    const includesAssignment = calls.some(call => assignmentTools.has(call.function.name))
    for (const { function: { name, arguments: args } } of calls) {
      let result
      switch (name) {
        case 'get_civilization_state':
          result = await callTool(client, name, args)
          timeline.record('chief.inspected_state', 'Chief checked the civilization state.', { bots: result.bots })
          break
        case 'get_task_report':
          if (!includesAssignment && pending.has(args?.taskId)) reports.push(...await readReports(args.taskId))
          result = await callTool(client, name, args)
          break
        case 'delegate_mining_task':
        case 'delegate_exploration_task':
          result = await delegate(name, args)
          break
        default:
          result = { error: 'Use one of the available MCP tools.' }
      }
      messages.push(toolMessage(name, { ...result, progress: progress() }))
    }
    publishReports(reports)
  }

  while (pending.size > 0) await readReports('any')
  timeline.record('run.completed', `Chief reached the run limit after assigning ${assignedTasks} task(s).`, { assignedTasks, reason: 'run_limit' })
}

async function main() {
  const url = new URL('/api/chat', process.env.OLLAMA_URL || 'http://localhost:11434')
  const model = process.env.OLLAMA_MODEL || 'qwen3.5:4b'
  const timeline = createTimeline()
  const interruption = new AbortController()
  const interrupt = () => interruption.abort(new Error('Chief interrupted. An assigned bot task may still be running.'))
  const client = new Client({ name: 'civ-sim-chief-loop', version: '0.1.0' })
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(__dirname, 'chief-mcp.js')],
    env: { CIV_SIM_RUN_ID: timeline.runId }
  })
  process.once('SIGINT', interrupt)
  process.once('SIGTERM', interrupt)
  let closeObserver
  try {
    console.log(`Timeline (UTC): ${timeline.filePath}`)
    timeline.record('run.started', `Chief using ${model}. ${startingHint}`, { model, startingHint })
    closeObserver = await observeBots(timeline)
    await client.connect(transport)
    await runChief(client, url, model, timeline, interruption.signal)
  } catch (error) {
    process.exitCode = 1
    const reason = interruption.signal.reason?.message || error.message
    timeline.record('run.stopped', `Chief stopped. ${reason}`, { reason })
  } finally {
    closeObserver?.()
    timeline.close()
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
    await client.close()
  }
}

main().catch(error => {
  process.exitCode = 1
  console.error(`Chief stopped. ${error.message}`)
})
