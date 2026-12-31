'use strict'

const { goals: { GoalFollow, GoalLookAtBlock } } = require('mineflayer-pathfinder')
const { setTimeout: delay } = require('node:timers/promises')

function countInventoryDrops(bot, dropTypes) {
  return dropTypes.reduce((total, type) => total + bot.inventory.count(type), 0)
}

function nearbyDrop(blockCenter, dropTypes, entity) {
  if (!entity.isValid || entity.position.distanceTo(blockCenter) > 3) return null
  const item = entity.getDroppedItem()
  return item && dropTypes.includes(item.type) ? item : null
}

async function collectDrops(bot, blockCenter, dropTypes, inventoryBefore, nearbyBefore, signal) {
  if (dropTypes.length === 0) return 0

  let following = null
  try {
    for (let tick = 0; tick < 100; tick += 2) {
      signal?.throwIfAborted()
      const pickedUp = countInventoryDrops(bot, dropTypes) - inventoryBefore
      if (pickedUp > 0) return pickedUp

      const drop = bot.nearestEntity(entity => {
        const item = nearbyDrop(blockCenter, dropTypes, entity)
        return item && item.count > (nearbyBefore.get(entity.id) || 0)
      })
      if (drop !== following) {
        following = drop
        bot.pathfinder.setGoal(drop ? new GoalFollow(drop, 0) : null, Boolean(drop))
      }

      await bot.waitForTicks(2)
    }

    return Math.max(0, countInventoryDrops(bot, dropTypes) - inventoryBefore)
  } finally {
    if (following) bot.pathfinder.setGoal(null)
  }
}

async function digWithConfirmation(bot, block) {
  const { x, y, z } = block.position
  const sectionX = x >> 4
  const sectionY = y >> 4
  const sectionZ = z >> 4
  const columnOffset = ((x & 15) << 4) | (z & 15)
  const sectionOffset = (columnOffset << 4) | (y & 15)
  let confirm
  const confirmed = new Promise(resolve => { confirm = resolve })
  let timeout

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
  try {
    await bot.dig(block, true, 'raycast')
    timeout = setTimeout(() => confirm(false), 2000)
    return await confirmed
  } finally {
    clearTimeout(timeout)
    bot._client.off('block_change', onBlockChange)
    bot._client.off('multi_block_change', onMultiBlockChange)
  }
}

async function approachBlock(bot, block) {
  if (bot.canDigBlock(block) && bot.canSeeBlock(block)) return true

  const timeout = new AbortController()
  try {
    const goal = new GoalLookAtBlock(block.position, bot.world)
    return await Promise.race([
      bot.pathfinder.goto(goal).then(() => true),
      delay(15000, false, { signal: timeout.signal })
    ])
  } catch (error) {
    if (error.name !== 'NoPath' && error.name !== 'Timeout') throw error
    return false
  } finally {
    timeout.abort()
    bot.pathfinder.setGoal(null)
  }
}

async function mineBlocks(bot, blockName, count, { maxDistance = 48, avoidSpawnRadius = 0, claims, signal, origin } = {}) {
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error('Mining count must be a nonnegative integer.')
  }
  if (count === 0) return { mined: 0, collected: 0 }

  const target = bot.registry.blocksByName[blockName]
  if (!target?.diggable) {
    throw new Error(`Unknown or unmineable block: ${blockName}`)
  }

  await bot.waitForChunksToLoad()
  signal?.throwIfAborted()
  const positions = bot.findBlocks({
    point: origin,
    matching: target.id,
    maxDistance,
    count: Math.max(32, count),
    useExtraInfo: avoidSpawnRadius > 0 ? block => {
      const { x, z } = block.position
      return Math.max(Math.abs(x - bot.spawnPoint.x), Math.abs(z - bot.spawnPoint.z)) > avoidSpawnRadius
    } : false
  })

  let mined = 0
  let collected = 0
  const dropTypes = target.drops || []
  const logPrefix = `[${bot.username}]`
  for (const position of positions) {
    signal?.throwIfAborted()
    let block = bot.blockAt(position)
    if (block?.type !== target.id) continue

    const claim = claims?.tryClaim(bot.game.dimension, position, bot)
    if (claim?.heldBy) {
      const status = claim.mined ? 'already mined by' : 'claimed by'
      console.log(`${logPrefix} Skipping ${blockName} at ${position}, ${status} ${claim.heldBy}.`)
      continue
    }
    if (claim) console.log(`${logPrefix} Claimed ${blockName} at ${position}.`)

    try {
      if (!await approachBlock(bot, block)) continue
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
        if (!await digWithConfirmation(bot, block)) {
          console.warn(`${logPrefix} Server did not confirm the dig at ${position}. Stopping the mining run.`)
          break
        }
      } catch (error) {
        if (error.message !== 'Block not in view') throw error
        continue
      }

      claim?.markMined()
      mined++
      console.log(`${logPrefix} Mined ${blockName} at ${position} (${mined}/${count}).`)
      const pickedUp = await collectDrops(bot, blockCenter, dropTypes, inventoryBefore, nearbyBefore, signal)
      collected += pickedUp
      if (pickedUp > 0) {
        const inventoryNow = countInventoryDrops(bot, dropTypes)
        console.log(`${logPrefix} Picked up ${pickedUp} item(s) from ${blockName}. Inventory now holds ${inventoryNow} matching item(s).`)
      } else if (dropTypes.length > 0) {
        console.warn(`${logPrefix} No ${blockName} drops reached the inventory after mining at ${position}.`)
      }
      if (mined === count) break
    } finally {
      claim?.release()
    }
  }

  return { mined, collected }
}

module.exports = { mineBlocks }
