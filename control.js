'use strict'

const { createConnection } = require('node:net')
const { controlSocket } = require('./task-console')

const socket = createConnection(controlSocket)
socket.on('connect', () => process.stdin.pipe(socket))
socket.pipe(process.stdout, { end: false })
socket.on('error', error => {
  process.exitCode = 1
  console.error(`Could not reach the bot console (${error.code}). Start it with npm start.`)
})
socket.on('close', () => {
  process.stdin.unpipe(socket)
  process.stdin.pause()
})
