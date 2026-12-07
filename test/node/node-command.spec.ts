import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { readNodeCommand } from '../../hooks/node-command.ts'

describe('readNodeCommand', () => {
  it('Proves the default: an unset nodePath starts node from PATH', () => {
    assert.equal(readNodeCommand({}), 'node')
  })

  it('Proves a set nodePath is the command that starts the child', () => {
    assert.equal(readNodeCommand({ nodePath: '/opt/node26/bin/node' }), '/opt/node26/bin/node')
  })

  it('Proves an empty or blank nodePath falls back to node from PATH', () => {
    assert.equal(readNodeCommand({ nodePath: '' }), 'node')
    assert.equal(readNodeCommand({ nodePath: '   ' }), 'node')
  })

  it('Proves surrounding spaces are trimmed from a set nodePath', () => {
    assert.equal(readNodeCommand({ nodePath: ' /opt/n/bin/node ' }), '/opt/n/bin/node')
  })

  it('Proves a non-string nodePath fails the load with a message naming nodePath', () => {
    for (const written of [5, null, ['node']]) {
      assert.throws(
        () => readNodeCommand({ nodePath: written }),
        (error: Error) => error.message.includes('nodePath'),
      )
    }
  })
})
