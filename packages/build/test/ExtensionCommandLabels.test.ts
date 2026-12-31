import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { root } from '../src/root.ts'

interface ManifestCommand {
  readonly id: string
  readonly label?: string
  readonly internal?: boolean
}

const internalCommandIds = [
  'remote-ssh.prepareWorkspace',
  'remote-ssh.disposeWorkspace',
  'remote-ssh.connectToProcess',
  'remote-ssh.request',
  'remote-ssh.forwardPort',
  'remote-ssh.stopForwardPort',
  'remote-ssh.download',
]

const visibleCommandIds = ['remote-ssh.connect', 'remote-ssh.cloudflare']

const readCommands = async (): Promise<readonly ManifestCommand[]> => {
  const extension = path.join(root, 'packages', 'extension')
  const manifest = JSON.parse(await readFile(path.join(extension, 'extension.json'), 'utf8')) as { commands?: ManifestCommand[] }
  ok(Array.isArray(manifest.commands), 'extension.json must declare commands')
  return manifest.commands
}

void test('every declared command has a non-empty label', async () => {
  const commands = await readCommands()
  ok(commands.length > 0, 'at least one command must be declared')
  for (const command of commands) {
    ok(typeof command.label === 'string' && command.label.trim().length > 0, `command ${command.id} must have a label`)
  }
})

void test('helper commands are labelled and stay internal', async () => {
  const commands = await readCommands()
  for (const id of internalCommandIds) {
    const command = commands.find((entry) => entry.id === id)
    ok(command, `command ${id} must be declared`)
    strictEqual(command.internal, true, `command ${id} must stay internal`)
    ok(command.label && command.label.startsWith('SSH: '), `command ${id} must have an SSH label`)
  }
})

void test('user-facing commands remain visible in the command palette', async () => {
  const commands = await readCommands()
  deepStrictEqual(
    commands
      .filter((command) => command.internal !== true)
      .map((command) => command.id)
      .sort(),
    [...visibleCommandIds].sort(),
  )
})
