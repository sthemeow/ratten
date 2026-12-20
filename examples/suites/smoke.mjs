import { existsSync, readFileSync } from 'node:fs'
if (!existsSync('answer.txt') || readFileSync('answer.txt', 'utf8').trim() !== '42')
  process.exitCode = 1
