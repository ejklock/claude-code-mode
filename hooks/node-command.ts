// Structural, so the node specs load this file without the kit's type package.
type PluginOptions = Readonly<Record<string, unknown>>

const DEFAULT_NODE_COMMAND = 'node'

/**
 * The command that starts the child: the `nodePath` setting without surrounding spaces, or `node` when it is unset
 * or blank, so the first node on PATH runs it.
 *
 * @param {Readonly<Record<string, unknown>>} options - The plugin's configuration.
 * @returns {string} The command to spawn.
 * @throws {Error} When `nodePath` is set to something other than a string.
 */
export function readNodeCommand(options: PluginOptions): string {
  const written = options.nodePath
  if (written === undefined) return DEFAULT_NODE_COMMAND
  if (typeof written !== 'string') throw new Error('The nodePath setting must be a string.')
  const command = written.trim()
  return command === '' ? DEFAULT_NODE_COMMAND : command
}
