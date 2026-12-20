#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { yaml } from '../config/index.ts'
import { Engine, preview } from '../engine/index.ts'
import { Failure } from '../executor/index.ts'
import { FakeExecutor } from '../executor/fake.ts'

function required(value: string | undefined) {
  if (!value) throw Error('MISSING_ARGUMENT')
  return value
}
async function main() {
  const [command, ...args] = process.argv.slice(2)
  const { values: o } = parseArgs({
    args,
    options: {
      state: { type: 'string', default: '.ratten' },
      repo: { type: 'string' },
      config: { type: 'string', default: 'examples' },
      request: { type: 'string' },
      key: { type: 'string' },
      id: { type: 'string' },
      expected: { type: 'string' },
      candidate: { type: 'string' },
      out: { type: 'string' },
    },
  })
  const input = () => ({
    config: o.config,
    repo: required(o.repo),
    request: yaml(readFileSync(required(o.request), 'utf8')),
  })
  if (command === 'plan') return preview(input())
  const engine = new Engine(o.state, new FakeExecutor())
  try {
    if (command === 'run') {
      if (o.id && [o.request, o.repo, o.key, o.expected].some((v) => v !== undefined))
        throw Error('RESUME_CONFLICT')
      const id =
        o.id ??
        engine.start({ ...input(), principal: 'local', key: required(o.key), expected: o.expected })
      return await engine.run(id)
    }
    const id = required(o.id)
    switch (command) {
      case 'cancel':
        return engine.cancel(id)
      case 'status':
        return engine.status(id)
      case 'report':
        return engine.report(id)
      case 'export':
        engine.export(id, Number(required(o.candidate)), required(o.out))
        return { status: 'exported', run_id: id }
      default:
        throw Error('UNKNOWN_COMMAND')
    }
  } finally {
    engine.close()
  }
}
try {
  const result = await main()
  console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2))
} catch (e) {
  console.error(
    e instanceof Failure && ['mismatch', 'snapshot_invalid'].includes(e.message)
      ? e.message
      : e instanceof Error && /^[A-Z_]+$/.test(e.message)
        ? e.message
        : 'INVALID_INPUT_OR_OPERATION',
  )
  process.exitCode = 1
}
