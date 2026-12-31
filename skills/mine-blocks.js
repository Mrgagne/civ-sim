'use strict'

const { goals: { GoalFollow, GoalLookAtBlock } } = require('mineflayer-pathfinder')
const { defaultSearchDistance } = require('../task-types')
const { walkToGoal } = require('./walk-to-goal')

function countInventoryDrops(bot, dropTypes) {
  return dropTypes.reduce((total, type) => total + bot.inventory.count(type), 0)
}

function nearbyDrop(blockCenter, dropTypes, entity) {
  if (!entity.isValid || entity.position.distanceTo(blockCenter) > 3) return null
  const item = entity.getDroppedItem()
  return item && dropTypes.includes(item.type) ? item : null
}

function isNewDrop(entity, blockCenter, dropTypes, nearbyBefore) {
  const item = nearbyDrop(blockCenter, dropTypes, entity)
  return item && item.count > (nearbyBefore.get(entity.id) || 0)
}

async function collectDrops(bot, dropTypes, inventoryBefore, matchesDrop, signal) {
  if (dropTypes.length === 0) return 0

  let following = null
  let ticksWithoutDrop = 0
  function stopFollowing() {
    if (following) bot.pathfinder.setGoal(null)
    following = null
  }
  signal?.addEventListener('abort', stopFollowing, { once: true })
  try {
    for (let tick = 0; tick < 100; tick += 2) {
      signal?.throwIfAborted()
      const pickedUp = countInventoryDrops(bot, dropTypes) - inventoryBefore
      if (pickedUp > 0) return pickedUp

      const drop = bot.nearestEntity(matchesDrop)
      ticksWithoutDrop = drop ? 0 : ticksWithoutDrop + 2
      if (drop !== following) {
        following = drop
        bot.pathfinder.setGoal(drop ? new GoalFollow(drop, 0) : null, Boolean(drop))
      }

      await bot.waitForTicks(2)
      if (ticksWithoutDrop >= 20) break
    }

    return Math.max(0, countInventoryDrops(bot, dropTypes) - inventoryBefore)
  } finally {
    signal?.removeEventListener('abort', stopFollowing)
    stopFollowing()
  }
}

async function digWithConfirmation(bot, block, signal) {
  const { x, y, z } = block.position
  const sectionX = x >> 4
  const sectionY = y >> 4
  const sectionZ = z >> 4
  const columnOffset = ((x & 15) << 4) | (z & 15)
  const sectionOffset = (columnOffset << 4) | (y & 15)
  let confirm
  const confirmed = new Promise(resolve => { confirm = resolve })
  let timeout

  function onAbort() {
    bot.stopDigging()
    confirm(false)
  }

  function checkState(stateId) {
    const serverBlock = bot.registry.blocksByStateId[stateId]
    if (serverBlock && serverBlock.id !== block.type) confirm(true)
  }

  function onBlockChange({ location, type }) {
    if (location.x === x && location.y === y && location.z === z) checkState(type)
  }

  function onMultiBlockChange({ chunkCoordinates, chunkX, chunkZ, records }) {
    if (bot.supportFeature('usesMultiblockSingleLong')) {
      if (chunkCoordinates.x !== sectionX || chunkCoordinates.y !== sectionY || chunkCoordinates.z !== sectionZ) return
      for (const record of records) {
        if ((record & 0xfff) === sectionOffset) checkState(record >> 12)
      }
    } else {
      if (chunkX !== sectionX || chunkZ !== sectionZ) return
      for (const { horizontalPos, y: recordY, blockId } of records) {
        if (recordY === y && horizontalPos === columnOffset) checkState(blockId)
      }
    }
  }

  // Mineflayer also updates its local world when the dig timer finishes.
  // Only a packet from the server can confirm that the block actually changed.
  bot._client.on('block_change', onBlockChange)
  bot._client.on('multi_block_change', onMultiBlockChange)
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    await bot.dig(block, true, 'raycast')
    signal?.throwIfAborted()
    timeout = setTimeout(() => confirm(false), 2000)
    const changed = await confirmed
    signal?.throwIfAborted()
    return changed
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', onAbort)
    bot._client.off('block_change', onBlockChange)
    bot._client.off('multi_block_change', onMultiBlockChange)
  }
}

async function approachBlock(bot, block, onProgress, signal) {
  if (bot.canDigBlock(block) && bot.canSeeBlock(block)) return true

  onProgress?.(`walking to ${block.position}`)
  const goal = new GoalLookAtBlock(block.position, bot.world)
  return !await walkToGoal(bot, goal, { signal })
}

function * findMiningTargets(bot, blockId, { origin, maxDistance, avoidSpawnRadius }) {
  const tried = new Set()
  while (true) {
    const positions = bot.findBlocks({
      point: origin,
      matching: blockId,
      maxDistance,
      count: 32,
      useExtraInfo: ({ position }) => {
        if (tried.has(position.toString())) return false
        if (avoidSpawnRadius === 0) return true
        const { x, z } = position
        return Math.max(Math.abs(x - bot.spawnPoint.x), Math.abs(z - bot.spawnPoint.z)) > avoidSpawnRadius
      }
    })
    if (positions.length === 0) return
    for (const position of positions) {
      tried.add(position.toString())
      yield position
    }
  }
}

async function mineBlocks(bot, blockName, count, {
  maxDistance = defaultSearchDistance, avoidSpawnRadius = 0, claims, signal, origin, onProgress
} = {}) {
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error('Mining count must be a nonnegative integer.')
  }
  if (count === 0) return { status: 'completed', detail: 'No blocks requested.', mined: 0, collected: 0 }

  const target = bot.registry.blocksByName[blockName]
  if (!target?.diggable) {
    throw new Error(`Unknown or unmineable block: ${blockName}`)
  }

  const searchOrigin = (origin || bot.entity.position).floored()
  await bot.waitForChunksToLoad()
  signal?.throwIfAborted()
  const dropTypes = target.drops || []
  const inventoryAtStart = countInventoryDrops(bot, dropTypes)
  const missedDrops = []
  const logPrefix = `[${bot.username}]`
  const positions = findMiningTargets(bot, target.id, { origin: searchOrigin, maxDistance, avoidSpawnRadius })
  let mined = 0
  let unsuccessfulTargets = 0
  let stopReason = `No ${blockName} found within ${maxDistance} blocks in loaded, searchable terrain.`
  for (const position of positions) {
    signal?.throwIfAborted()
    stopReason = `No more reachable, unclaimed ${blockName} targets within ${maxDistance} blocks.`
    let block = bot.blockAt(position)
    const currentFooting = bot.entity.position.floored().offset(0, -1, 0)
    if (block?.type !== target.id || position.equals(currentFooting)) continue

    const claim = claims?.tryClaim(bot.game.dimension, position, bot)
    if (claim?.heldBy) {
      const status = claim.mined ? 'already mined by' : 'claimed by'
      console.log(`${logPrefix} Skipping ${blockName} at ${position}, ${status} ${claim.heldBy}.`)
      continue
    }
    if (claim) console.log(`${logPrefix} Claimed ${blockName} at ${position}.`)

    try {
      if (unsuccessfulTargets === 32) {
        stopReason = 'Tried 32 targets without another confirmed break.'
        break
      }
      unsuccessfulTargets++
      if (!await approachBlock(bot, block, onProgress, signal)) {
        console.log(`${logPrefix} Couldn't reach ${blockName} at ${position}. Trying another target.`)
        continue
      }
      signal?.throwIfAborted()

      block = bot.blockAt(position)
      const footing = bot.entity.position.floored().offset(0, -1, 0)
      if (block?.type !== target.id || !bot.canDigBlock(block) || position.equals(footing)) continue

      const blockCenter = position.offset(0.5, 0.5, 0.5)
      const inventoryBefore = countInventoryDrops(bot, dropTypes)
      const nearbyBefore = new Map()
      for (const entity of Object.values(bot.entities)) {
        const item = nearbyDrop(blockCenter, dropTypes, entity)
        if (item) nearbyBefore.set(entity.id, item.count)
      }

      try {
        onProgress?.(`digging ${blockName} at ${position}`)
        if (!await digWithConfirmation(bot, block, signal)) {
          stopReason = `Server did not confirm the dig at ${position}.`
          break
        }
      } catch (error) {
        if (error.message !== 'Block not in view') throw error
        continue
      }

      claim?.markMined()
      mined++
      unsuccessfulTargets = 0
      console.log(`${logPrefix} Mined ${blockName} at ${position} (${mined}/${count}).`)
      const matchesDrop = entity => isNewDrop(entity, blockCenter, dropTypes, nearbyBefore)
      onProgress?.(`collecting drops at ${position}, ${mined}/${count} mined`)
      const pickedUp = await collectDrops(bot, dropTypes, inventoryBefore, matchesDrop, signal)
      if (pickedUp > 0) {
        const inventoryNow = countInventoryDrops(bot, dropTypes)
        console.log(`${logPrefix} Picked up ${pickedUp} item(s) from ${blockName}. Inventory now holds ${inventoryNow} matching item(s).`)
      } else if (dropTypes.length > 0) {
        missedDrops.push(matchesDrop)
        console.warn(`${logPrefix} No ${blockName} drops reached the inventory after mining at ${position}.`)
      }
      if (mined === count) break
    } finally {
      claim?.release()
    }
  }

  if (missedDrops.length > 0) {
    const matchesMissedDrop = entity => entity.position.distanceTo(bot.entity.position) <= 8 &&
      missedDrops.some(matchesDrop => matchesDrop(entity))
    for (let attempt = 0; attempt < missedDrops.length && bot.nearestEntity(matchesMissedDrop); attempt++) {
      onProgress?.(`recovering nearby drops, ${mined}/${count} mined`)
      const inventoryBefore = countInventoryDrops(bot, dropTypes)
      const recovered = await collectDrops(bot, dropTypes, inventoryBefore, matchesMissedDrop, signal)
      if (!recovered) break
      console.log(`${logPrefix} Recovered ${recovered} nearby ${blockName} item(s).`)
    }
  }

  const collected = Math.max(0, countInventoryDrops(bot, dropTypes) - inventoryAtStart)
  const summary = `Mined ${mined}/${count} ${blockName} and collected ${collected} item(s).`
  if (mined === count) return { status: 'completed', detail: summary, mined, collected }
  return {
    status: mined > 0 ? 'partial' : 'failed',
    detail: `${stopReason} ${summary}`,
    mined,
    collected,
    stopReason
  }
}

module.exports = { mineBlocks }
