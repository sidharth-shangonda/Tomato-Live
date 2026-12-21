import { fork } from 'node:child_process'

// Run the same entry points as deployment. A failed child brings down the local stack.
const children = ['worker', 'worker', 'api'].map((name) => fork('dist/src/' + name + '.js', []))
let stopping = false
function close(failed = false) {
  if (stopping) return
  stopping = true
  if (failed) process.exitCode = 1
  for (const child of children)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
}
for (const child of children) child.once('exit', () => close(true))
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => close())
