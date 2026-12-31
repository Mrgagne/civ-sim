'use strict'

const { goals: { GoalXZ } } = require('mineflayer-pathfinder')
const { directions } = require('../task-types')
const { walkToGoal } = require('./walk-to-goal')

const waypointSpacing = 16
const taskTimeoutMs = 120000

async function explore(bot, direction, distance, { signal, onProgress } = {}) {
  if (!Object.hasOwn(directions, direction) || !Number.isSafeInteger(distance) || distance < 1) {
    throw new Error('Exploration needs a cardinal direction and a positive whole-number distance.')
  }
  const [dx, dz] = directions[direction]
  const start = bot.entity.position.floored()
  const dimension = bot.game.dimension
  const deadline = performance.now() + taskTimeoutMs
  let reason

  // Short waypoints let the bot plan through chunks as they load.
  for (let step = Math.min(waypointSpacing, distance); ; step = Math.min(step + waypointSpacing, distance)) {
    signal?.throwIfAborted()
    const remainingTime = deadline - performance.now()
    if (remainingTime <= 0) {
      reason = 'Exploration timed out.'
      break
    }
    const goal = new GoalXZ(start.x + dx * step, start.z + dz * step)
    onProgress?.(`exploring ${direction} toward x=${goal.x}, z=${goal.z}`)
    reason = await walkToGoal(bot, goal, { signal, timeoutMs: Math.min(15000, remainingTime) })
    if (bot.game.dimension !== dimension) {
      return { status: 'failed', detail: 'The bot changed dimensions during exploration.' }
    }
    if (!goal.isEnd(bot.entity.position.floored())) {
      reason ||= 'Could not reach the waypoint.'
      break
    }
    reason = null
    if (step === distance) break
  }

  const { x, y, z } = bot.entity.position.floored()
  const distanceReached = Math.max(0, Math.min(distance, (x - start.x) * dx + (z - start.z) * dz))
  const status = !reason ? 'completed' : distanceReached > 0 ? 'partial' : 'failed'
  const detail = `Reached ${distanceReached}/${distance} blocks ${direction}. Ended at (${x}, ${y}, ${z}) in ${dimension}.`
  return { status, detail: reason ? `${detail} ${reason}` : detail, distanceReached, position: { x, y, z, dimension } }
}

module.exports = { explore }
