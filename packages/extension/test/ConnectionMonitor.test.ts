import type { NotificationType } from '@lvce-editor/api'
import { afterEach, expect, test } from '@jest/globals'
import {
  getReconnectingMessage,
  isWatching,
  parseState,
  stop,
  stopWorkspace,
  watch,
  type ConnectionMonitorDependencies,
} from '../src/parts/ConnectionMonitor/ConnectionMonitor.ts'

const workspaceUri = 'remote-ssh://example.com/work'

afterEach(() => {
  stop()
})

const createDependencies = (
  states: readonly unknown[],
): ConnectionMonitorDependencies & {
  readonly done: Promise<void>
  readonly events: string[]
  readonly versions: number[]
} => {
  const events: string[] = []
  const versions: number[] = []
  const queue = [...states]
  const { promise: done, resolve } = Promise.withResolvers<void>()
  let time = 1000
  return {
    done,
    endProgress: async (id): Promise<void> => {
      events.push(`end ${id}`)
    },
    events,
    log: async (message): Promise<void> => {
      events.push(`log ${message}`)
    },
    notify: async (type: NotificationType, message: string): Promise<void> => {
      events.push(`notify ${type} ${message}`)
    },
    now: (): number => {
      time += 250
      return time
    },
    refreshBackend: async (uri): Promise<void> => {
      events.push(`refresh ${uri}`)
    },
    retryDelay: async (): Promise<void> => {
      events.push('retry')
    },
    startProgress: async (message): Promise<number> => {
      events.push(`start ${message}`)
      return 7
    },
    updateProgress: async (id, message): Promise<void> => {
      events.push(`update ${id} ${message}`)
    },
    versions,
    waitForState: async (_uri, version): Promise<unknown> => {
      versions.push(version)
      if (queue.length === 0) {
        resolve()
        return new Promise(() => {})
      }
      const next = queue.shift()
      if (next instanceof Error) {
        throw next
      }
      return next
    },
  }
}

test('shows reconnect progress and refreshes the backend after reconnecting', async () => {
  const dependencies = createDependencies([
    {
      attempt: 0,
      error: 'Connection reset',
      maxAttempts: 3,
      status: 'reconnecting',
      version: 1,
    },
    {
      attempt: 1,
      error: '',
      maxAttempts: 3,
      status: 'reconnecting',
      version: 2,
    },
    {
      attempt: 2,
      error: 'Network is unreachable',
      maxAttempts: 3,
      status: 'reconnecting',
      version: 3,
    },
    { attempt: 0, error: '', maxAttempts: 0, status: 'connected', version: 4 },
  ])
  void watch(workspaceUri, dependencies)
  await dependencies.done
  expect(dependencies.versions).toStrictEqual([0, 1, 2, 3, 4])
  expect(dependencies.events).toStrictEqual([
    `log Lost connection to SSH workspace ${workspaceUri}: Connection reset`,
    'start Disconnected. Attempting to reconnect…',
    'update 7 Disconnected. Attempting to reconnect… (attempt 1 of 3)',
    `log Reconnecting to SSH workspace ${workspaceUri} (attempt 1 of 3)`,
    'update 7 Disconnected. Attempting to reconnect… (attempt 2 of 3)',
    `log Reconnecting to SSH workspace ${workspaceUri} (attempt 2 of 3); previous attempt failed: Network is unreachable`,
    'end 7',
    `refresh ${workspaceUri}`,
    `log Reconnected to SSH workspace ${workspaceUri} in 250 ms`,
  ])
})

test('reports an error when reconnecting fails', async () => {
  const dependencies = createDependencies([
    {
      attempt: 1,
      error: '',
      maxAttempts: 2,
      status: 'reconnecting',
      version: 5,
    },
    {
      attempt: 0,
      error: 'example.com: The SSH host could not be reached',
      maxAttempts: 0,
      status: 'disconnected',
      version: 6,
    },
  ])
  void watch(workspaceUri, dependencies)
  await dependencies.done
  expect(dependencies.events).toStrictEqual([
    `log Lost connection to SSH workspace ${workspaceUri}`,
    'start Disconnected. Attempting to reconnect… (attempt 1 of 2)',
    `log Reconnecting to SSH workspace ${workspaceUri} (attempt 1 of 2)`,
    'end 7',
    'log ERROR: Lost connection to the SSH host and could not reconnect: example.com: The SSH host could not be reached',
    'notify error Lost connection to the SSH host and could not reconnect: example.com: The SSH host could not be reached',
  ])
})

test('does not report the initial connection as a reconnection', async () => {
  const dependencies = createDependencies([{ status: 'connected', version: 3 }])
  void watch(workspaceUri, dependencies)
  await dependencies.done
  expect(dependencies.events).toStrictEqual([])
})

test('retries after invalid states and stops when the workspace is disposed', async () => {
  const dependencies = createDependencies([
    new Error('rpc failed'),
    { status: 'unknown', version: 1 },
    { attempt: 1, maxAttempts: 2, status: 'reconnecting', version: 2 },
    { status: 'disposed', version: 3 },
  ])
  await watch(workspaceUri, dependencies)
  expect(isWatching(workspaceUri)).toBe(false)
  expect(dependencies.events).toStrictEqual([
    'retry',
    'retry',
    `log Lost connection to SSH workspace ${workspaceUri}`,
    'start Disconnected. Attempting to reconnect… (attempt 1 of 2)',
    `log Reconnecting to SSH workspace ${workspaceUri} (attempt 1 of 2)`,
    'end 7',
  ])
})

test('ignores states that arrive after the workspace stopped watching', async () => {
  const { promise, resolve } = Promise.withResolvers<unknown>()
  const dependencies = createDependencies([])
  const watching = watch(workspaceUri, {
    ...dependencies,
    waitForState: () => promise,
  })
  expect(isWatching(workspaceUri)).toBe(true)
  stopWorkspace(workspaceUri)
  resolve({ attempt: 1, maxAttempts: 2, status: 'reconnecting', version: 1 })
  await watching
  expect(dependencies.events).toStrictEqual([])
})

test('validates connection states', () => {
  expect(() => parseState(undefined)).toThrow('Remote SSH returned an invalid connection state')
  expect(parseState({ status: 'connected', version: 2 })).toStrictEqual({
    attempt: 0,
    error: '',
    maxAttempts: 0,
    status: 'connected',
    version: 2,
  })
  expect(
    getReconnectingMessage({
      attempt: 3,
      error: '',
      maxAttempts: 10,
      status: 'reconnecting',
      version: 1,
    }),
  ).toBe('Disconnected. Attempting to reconnect… (attempt 3 of 10)')
})
