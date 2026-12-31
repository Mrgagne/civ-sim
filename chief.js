'use strict'

const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js')

const goal = { block: 'sand', count: 4 }
const maxModelTurns = 12
const maxMiningTasks = 4
const taskReportTimeoutMs = 150000
const pendingStates = new Set(['queued', 'running'])

const systemPrompt = [
  'You are the chief of a small Minecraft civilization.',
  'Meet the current collection objective by delegating mining work to a ready bot.',
  'Choose exactly one tool call at a time. Use the supplied initial state to choose a bot.',
  'Use delegate_mining_task with the objective block and a count equal to the remaining items needed.',
  'The harness waits for the assigned task and returns its report before you decide again.',
  'Count only items collected in this run. Use the report to decide whether more work is needed.',
  'If the work is blocked, briefly describe the blocker.'
].join(' ')

async function callTool(client, name, args = {}) {
  const response = await client.callTool({ name, arguments: args })
  if (response.isError || !response.structuredContent) {
    const detail = response.content.find(item => item.type === 'text')?.text
    throw new Error(`${name} failed. ${detail || 'No structured result was returned.'}`)
  }
  return response.structuredContent
}

async function askChief(url, model, messages, tools) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, think: false, stream: false, messages, tools, options: { temperature: 0 } }),
    signal: AbortSignal.timeout(60000)
  })
  if (!response.ok) throw new Error(`Ollama returned HTTP ${response.status}. ${await response.text()}`)
  const { message } = await response.json()
  if (message?.role !== 'assistant') throw new Error('Ollama did not return an assistant message.')
  return message
}

async function waitForTask(client, taskId) {
  const deadline = performance.now() + taskReportTimeoutMs
  while (performance.now() < deadline) {
    const report = await callTool(client, 'get_task_report', { taskId })
    if (!pendingStates.has(report.state)) return report
    await delay(1000)
  }
  throw new Error(`Task ${taskId} is still pending. Check its report before submitting more work.`)
}

function toolMessage(name, result) {
  return { role: 'tool', tool_name: name, content: JSON.stringify(result) }
}

async function collectSand(client, url, model) {
  const { tools: availableTools } = await client.listTools()
  const tools = availableTools.map(({ name, description, inputSchema }) => ({
    type: 'function', function: { name, description, parameters: inputSchema }
  }))
  const initialState = await callTool(client, 'get_civilization_state')
  if (!initialState.bots.length) throw new Error('No bots are ready for work.')
  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: JSON.stringify({ objective: goal, collectedThisRun: 0, initialState }) }
  ]

  let collected = 0
  let assignedTasks = 0
  let turnsWithoutTool = 0
  for (let turn = 0; turn < maxModelTurns; turn++) {
    const message = await askChief(url, model, messages, tools)
    messages.push(message)
    const calls = message.tool_calls || []
    if (!calls.length) {
      if (++turnsWithoutTool >= 2) {
        throw new Error(`The chief stopped after collecting ${collected}/${goal.count} ${goal.block}. ${message.content || ''}`)
      }
      messages.push({ role: 'user', content: `There are ${goal.count - collected} ${goal.block} still needed. Make one tool call to continue.` })
      continue
    }
    turnsWithoutTool = 0

    if (calls.length !== 1) {
      for (const call of calls) {
        messages.push(toolMessage(call.function.name, { error: 'Send one tool call at a time.' }))
      }
      continue
    }

    const { name, arguments: args } = calls[0].function
    if (name === 'get_civilization_state' || name === 'get_task_report') {
      messages.push(toolMessage(name, await callTool(client, name, args)))
      continue
    }

    const remaining = goal.count - collected
    if (name !== 'delegate_mining_task' || typeof args?.bot !== 'string' || args.block !== goal.block ||
        !Number.isSafeInteger(args.count) || args.count < 1 || args.count > remaining) {
      messages.push(toolMessage(name, { error: `Assign a bot to mine between 1 and ${remaining} ${goal.block}.` }))
      continue
    }

    console.log(`Chief assigns ${args.bot} to mine ${args.count} ${args.block}.`)
    const task = await callTool(client, name, args)
    assignedTasks++
    console.log(`Waiting for task ${task.taskId}.`)
    const report = await waitForTask(client, task.taskId)
    const mined = report.outcome?.mined ?? 0
    const pickedUp = report.outcome?.collected ?? 0
    collected += pickedUp
    console.log(`Task ${report.taskId} ${report.state}. Mined ${mined}, collected ${pickedUp}. Goal progress ${collected}/${goal.count}.`)
    if (report.outcome?.reason || report.error?.message) console.log(report.outcome?.reason || report.error?.message)
    if (collected >= goal.count) {
      console.log(`Goal met. Collected ${collected} ${goal.block}.`)
      return
    }
    if (assignedTasks >= maxMiningTasks) break

    messages.push(toolMessage(name, { report, collectedThisRun: collected, stillNeeded: goal.count - collected }))
  }

  throw new Error(`Stopped at the run limit after collecting ${collected}/${goal.count} ${goal.block}.`)
}

async function main() {
  const url = new URL('/api/chat', process.env.OLLAMA_URL || 'http://localhost:11434')
  const model = process.env.OLLAMA_MODEL || 'qwen3.5:4b'
  const client = new Client({ name: 'civ-sim-chief-loop', version: '0.1.0' })
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(__dirname, 'chief-mcp.js')]
  })
  try {
    await client.connect(transport)
    console.log(`Chief using ${model}. Goal to collect ${goal.count} ${goal.block}.`)
    await collectSand(client, url, model)
  } finally {
    await client.close()
  }
}

main().catch(error => {
  process.exitCode = 1
  console.error(`Chief stopped. ${error.message}`)
})
