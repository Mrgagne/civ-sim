'use strict'

function createBlockClaims() {
  const claims = new Map()

  return {
    tryClaim(dimension, position, bot) {
      const key = `${dimension}:${position.x},${position.y},${position.z}`
      const existing = claims.get(key)
      if (existing) return { heldBy: existing.bot.username, mined: existing.mined }

      const claim = { bot, mined: false }
      claims.set(key, claim)

      return {
        markMined() {
          if (claims.get(key) === claim) claim.mined = true
        },
        release() {
          if (claims.get(key) === claim && !claim.mined) claims.delete(key)
        }
      }
    },
    releaseAll(bot) {
      for (const [key, claim] of claims) {
        if (claim.bot === bot && !claim.mined) claims.delete(key)
      }
    }
  }
}

module.exports = { createBlockClaims }
