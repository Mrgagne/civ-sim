'use strict'

const taskStatuses = ['partial', 'completed', 'failed', 'died']
const defaultSearchDistance = 64
const directions = Object.freeze({
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0]
})

function taskObjective(task) {
  return task.skill === 'explore'
    ? { direction: task.direction, distance: task.distance }
    : { block: task.blockName, count: task.count }
}

function describeObjective(objective) {
  return 'direction' in objective
    ? `explore ${objective.distance} blocks ${objective.direction}`
    : `mine ${objective.count} ${objective.block}`
}

module.exports = { taskStatuses, defaultSearchDistance, directions, taskObjective, describeObjective }
