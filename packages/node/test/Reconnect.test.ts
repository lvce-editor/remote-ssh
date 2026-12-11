import { deepStrictEqual, rejects, strictEqual } from 'node:assert/strict'
import { test } from 'node:test'
import {
  isRetryable,
  reconnect,
  reconnectDelays,
} from '../src/parts/Reconnect/Reconnect.ts'
import { RemoteSshError } from '../src/parts/RemoteSshError/RemoteSshError.ts'

void test('starts the first reconnection attempt immediately and backs off', () => {
  strictEqual(reconnectDelays[0], 0)
  for (let index = 1; index < reconnectDelays.length; index++) {
    strictEqual(reconnectDelays[index] >= reconnectDelays[index - 1], true)
  }
})

void test('retries transient failures until a connection succeeds', async () => {
  const waits: number[] = []
  const attempts: Array<[number, number]> = []
  const retried: unknown[] = []
  let calls = 0
  const result = await reconnect({
    connect: async () => {
      calls++
      if (calls < 3) {
        throw new RemoteSshError('offline', 'E_SSH_HOST_UNREACHABLE')
      }
      return 'connection'
    },
    delays: [0, 10, 20, 30],
    onAttempt: (attempt, maxAttempts) => {
      attempts.push([attempt, maxAttempts])
    },
    onRetry: (error) => {
      retried.push(error)
    },
    signal: new AbortController().signal,
    wait: async (milliseconds) => {
      waits.push(milliseconds)
    },
  })
  strictEqual(result, 'connection')
  deepStrictEqual(waits, [10, 20])
  deepStrictEqual(attempts, [
    [1, 4],
    [2, 4],
    [3, 4],
  ])
  strictEqual(retried.length, 2)
})

void test('gives up after the last attempt with the last error', async () => {
  let calls = 0
  await rejects(
    reconnect({
      connect: async () => {
        calls++
        throw new Error(`failure ${calls}`)
      },
      delays: [0, 0, 0],
      onAttempt: () => {},
      signal: new AbortController().signal,
    }),
    { message: 'failure 3' },
  )
  strictEqual(calls, 3)
})

void test('does not retry failures that need the user to act', async () => {
  let calls = 0
  await rejects(
    reconnect({
      connect: async () => {
        calls++
        throw new RemoteSshError('denied', 'E_SSH_AUTHENTICATION_FAILED')
      },
      delays: [0, 0, 0],
      onAttempt: () => {},
      signal: new AbortController().signal,
    }),
    { code: 'E_SSH_AUTHENTICATION_FAILED' },
  )
  strictEqual(calls, 1)
  strictEqual(
    isRetryable(new RemoteSshError('changed', 'E_SSH_HOST_KEY_FAILED')),
    false,
  )
  strictEqual(
    isRetryable(new RemoteSshError('lost', 'E_SSH_CONNECTION_LOST')),
    true,
  )
  strictEqual(isRetryable(new Error('timeout')), true)
})

void test('stops waiting when the workspace is closed', async () => {
  const controller = new AbortController()
  let calls = 0
  const reconnecting = reconnect({
    connect: async () => {
      calls++
      throw new Error('offline')
    },
    delays: [0, 60_000],
    onAttempt: () => {},
    signal: controller.signal,
  })
  await new Promise((resolve) => setImmediate(resolve))
  controller.abort(new Error('closed'))
  await rejects(reconnecting, { message: 'closed' })
  strictEqual(calls, 1)
})
