// Entry point of the codemode child. Plain JavaScript with no top-level await, so an old Node parses it and reaches
// the version check; main.ts needs type stripping, which a Node older than the minimum cannot load.
import { nodeVersionProblem } from './node-version.mjs'

const problem = nodeVersionProblem(process.versions.node, process.execPath)
if (problem === undefined) {
  // A load failure is an unhandled rejection: Node prints it and exits non-zero.
  void import('./main.ts')
} else {
  process.stderr.write(`${problem}\n`)
  process.exitCode = 1
}
