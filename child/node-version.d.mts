/** The oldest Node.js, as MAJOR.MINOR, that runs the child's TypeScript sources through type stripping. */
export const MINIMUM_NODE: string

/**
 * Decides whether a Node.js release can start the codemode child.
 *
 * @param version - The release as `process.versions.node` spells it, MAJOR.MINOR.PATCH.
 * @param execPath - The executable that runs it, named in the message.
 * @returns One line saying what is wrong and how to fix it, or undefined when the release is accepted.
 */
export function nodeVersionProblem(version: string, execPath: string): string | undefined
