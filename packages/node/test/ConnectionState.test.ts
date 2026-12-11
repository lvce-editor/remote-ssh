import { deepStrictEqual, strictEqual } from 'node:assert/strict'
import { test } from 'node:test'
import * as ConnectionState from '../src/parts/ConnectionState/ConnectionState.ts'

void test('reports a connected state before any connection change', () => {
  ConnectionState.clear()
  deepStrictEqual(ConnectionState.get('unknown-host'), {
    attempt: 0,
    error: '',
    maxAttempts: 0,
    status: 'connected',
    version: 0,
  })
})

void test('resolves waiters when the connection state changes', async () => {
  ConnectionState.clear()
  const waiting = ConnectionState.waitForChange('host', 0)
  const state = ConnectionState.set('host', {
    attempt: 1,
    error: 'Network is unreachable',
    maxAttempts: 3,
    status: 'reconnecting',
  })
  deepStrictEqual(await waiting, state)
  strictEqual(state.status, 'reconnecting')
  strictEqual(state.attempt, 1)
})

void test('returns a newer state immediately instead of waiting', async () => {
  ConnectionState.clear()
  const first = ConnectionState.set('host', { status: 'reconnecting' })
  const second = ConnectionState.set('host', { status: 'connected' })
  strictEqual(second.version > first.version, true)
  deepStrictEqual(
    await ConnectionState.waitForChange('host', first.version),
    second,
  )
})

void test('keeps hosts independent', async () => {
  ConnectionState.clear()
  let resolved = false
  const waiting = ConnectionState.waitForChange('other', 0)
  void waiting.finally(() => {
    resolved = true
  })
  ConnectionState.set('host', { status: 'reconnecting' })
  await Promise.resolve()
  strictEqual(resolved, false)
  ConnectionState.set('other', { error: 'gone', status: 'disconnected' })
  const state = await waiting
  strictEqual(state.error, 'gone')
})

void test('releases waiters with a disposed state', async () => {
  ConnectionState.clear()
  const waiting = ConnectionState.waitForChange('host', 0)
  const cleared = ConnectionState.waitForChange('other', 0)
  ConnectionState.dispose('host')
  const disposed = await waiting
  strictEqual(disposed.status, 'disposed')
  strictEqual(ConnectionState.get('host').status, 'connected')
  ConnectionState.clear()
  const other = await cleared
  strictEqual(other.status, 'disposed')
})
