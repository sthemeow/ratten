import { parentPort, workerData } from 'node:worker_threads'
import { Store } from '../src/store/index.ts'
const { file, built, start } = workerData
const db = new Store(file)
const flag = new Int32Array(start)
parentPort!.postMessage('ready')
if (Atomics.wait(flag, 0, 0, 30000) === 'timed-out') throw Error('barrier')
const id = db.start('user', 'same', built.plan.request, () => built)
const leased = !!db.claim(id)
db.close()
parentPort!.postMessage({ id, leased })
