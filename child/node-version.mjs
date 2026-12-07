// Plain JavaScript with no dependency and no syntax newer than Node 16: the launcher loads this file on the very
// Node it may have to refuse, so it must parse there.

/** The oldest Node.js, as MAJOR.MINOR, that runs the child's TypeScript sources through type stripping. */
export const MINIMUM_NODE = '22.19'

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/

/**
 * Decides whether a Node.js release can start the codemode child.
 *
 * @param {string} version - The release as `process.versions.node` spells it, MAJOR.MINOR.PATCH.
 * @param {string} execPath - The executable that runs it, named in the message.
 * @returns {string | undefined} One line saying what is wrong and how to fix it, or undefined when the release is
 *   accepted. A version that cannot be read counts as too old.
 */
export function nodeVersionProblem(version, execPath) {
  const [requiredMajor, requiredMinor] = MINIMUM_NODE.split('.').map(Number)
  const match = VERSION.exec(version)
  if (match !== null) {
    const major = Number(match[1])
    const minor = Number(match[2])
    if (major > requiredMajor || (major === requiredMajor && minor >= requiredMinor)) return undefined
  }
  return (
    `codemode needs Node.js ${MINIMUM_NODE} or newer, but ${execPath} is ${version}; ` +
    'set the codemode plugin option nodePath to a newer node, or put one first on PATH.'
  )
}
