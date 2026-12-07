import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { nodeVersionProblem } from '../../child/node-version.mjs'

const EXEC_PATH = '/x/v18/bin/node'

describe('the Node.js version a codemode child may start on', () => {
  const ACCEPTED: [string, string][] = [
    ['the minimum itself', '22.19.0'],
    ['a later minor of the minimum major', '22.20.0'],
    ['a later major', '23.0.0'],
    ['a two-digit minor under a later major', '26.10.0'],
    ['the minimum minor with a later patch', '22.19.7'],
    ['a pre-release build of the minimum', '22.19.0-nightly20260101abc'],
  ]
  for (const [title, version] of ACCEPTED) {
    it(`accepts ${title} (${version})`, () => {
      assert.equal(nodeVersionProblem(version, EXEC_PATH), undefined)
    })
  }

  const REFUSED: [string, string][] = [
    ['one minor below the minimum', '22.18.9'],
    ['the last release of the previous major', '21.99.0'],
    ['an old major', '18.20.0'],
    ['an empty version', ''],
    ['a version that is not numeric', 'abc'],
    ['a version with a missing patch', '22.19'],
    ['a version with a trailing word', '22.19.0 beta'],
    ['a version with a leading word', 'v22.19.0'],
  ]
  for (const [title, version] of REFUSED) {
    it(`refuses ${title} (${JSON.stringify(version)}) with a message`, () => {
      const message = nodeVersionProblem(version, EXEC_PATH)
      assert.equal(typeof message, 'string')
      assert.notEqual(message, '')
    })
  }

  it('names the required version, the version and path found and the nodePath option on one line', () => {
    const message = nodeVersionProblem('18.20.0', EXEC_PATH)
    assert.equal(
      message,
      'codemode needs Node.js 22.19 or newer, but /x/v18/bin/node is 18.20.0; ' +
        'set the codemode plugin option nodePath to a newer node, or put one first on PATH.',
    )
    assert.doesNotMatch(message ?? '', /\n/)
  })

  it('names the text it could not read when the version is malformed', () => {
    const message = nodeVersionProblem('abc', EXEC_PATH)
    assert.match(message ?? '', /22\.19/)
    assert.match(message ?? '', /abc/)
    assert.match(message ?? '', /\/x\/v18\/bin\/node/)
    assert.match(message ?? '', /nodePath/)
    assert.doesNotMatch(message ?? '', /\n/)
  })
})
