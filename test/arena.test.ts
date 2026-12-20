import test from 'node:test'
import { execFileSync } from 'node:child_process'
test('two seat servers bind concurrently and report distinct loopback ports via Orca readiness', () => {
  execFileSync('/usr/bin/python3', ['-I', '-S', '-B', 'test/ports.py'], { timeout: 10000 })
})
