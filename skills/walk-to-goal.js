'use strict'

const { setTimeout: delay } = require('node:timers/promises')

const maxReplans = 2

function formatPosition({ x, y, z }) {
  return `(${x.toFixed(2)}, ${y.toFixed(2)}, ${z.toFixed(2)})`
}

async function walkToGoal(bot, goal, { signal, timeoutMs = 15000 } = {}) {
  signal?.throwIfAborted()
  const timer = new AbortController()
  let stopWalking
  const stopped = new Promise(resolve => { stopWalking = resolve })
  let replans = 0
  let path = []
  let waypoint
  let triedJump = false
  let serverMoves = 0

  function onForcedMove() {
    serverMoves++
  }

  function onPathUpdate(update) {
    // Pathfinder uses this same array and shifts off each waypoint it reaches.
    path = update.path
  }

  function trackJump() {
    const next = path[0]
    if (!next) return
    if (next.x !== waypoint?.x || next.y !== waypoint?.y || next.z !== waypoint?.z) {
      waypoint = next
      triedJump = false
    }
    triedJump ||= bot.controlState.jump
  }

  function onPathReset(reason) {
    if (reason === 'stuck') {
      // This event fires before Pathfinder clears the path and movement controls.
      trackJump()
      const next = path[0]
      const target = next ? formatPosition(next) : 'unknown'
      const jump = next ? (triedJump ? 'yes' : 'no') : 'unknown'
      const detail = `Stuck at ${formatPosition(bot.entity.position)}. Next waypoint ${target}. Jump input: ${jump}. Server position resets: ${serverMoves}.`
      serverMoves = 0
      if (replans === maxReplans) {
        const failure = `${detail} Gave up after ${replans} replans.`
        console.warn(`[${bot.username}] ${failure}`)
        stopWalking(failure)
      } else {
        replans++
        console.warn(`[${bot.username}] ${detail} Replanning (${replans}/${maxReplans}).`)
      }
    }
    path = []
    waypoint = undefined
    triedJump = false
  }
  function onAbort() {
    stopWalking()
  }
  bot.on('path_update', onPathUpdate)
  bot.on('physicsTick', trackJump)
  bot.on('path_reset', onPathReset)
  bot.on('forcedMove', onForcedMove)
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const detail = await Promise.race([
      bot.pathfinder.goto(goal).then(() => null),
      stopped,
      delay(timeoutMs, 'The walk timed out.', { signal: timer.signal })
    ])
    signal?.throwIfAborted()
    return detail
  } catch (error) {
    signal?.throwIfAborted()
    if (['NoPath', 'Timeout', 'PathStopped'].includes(error.name)) return error.message
    throw error
  } finally {
    timer.abort()
    signal?.removeEventListener('abort', onAbort)
    bot.off('path_update', onPathUpdate)
    bot.off('physicsTick', trackJump)
    bot.off('path_reset', onPathReset)
    bot.off('forcedMove', onForcedMove)
    bot.pathfinder.setGoal(null)
  }
}

module.exports = { walkToGoal }
