import { deepStrictEqual, rejects, strictEqual } from 'node:assert/strict'
import { test } from 'node:test'
import { RemoteSshError } from '../src/parts/RemoteSshError/RemoteSshError.ts'
import { create } from '../src/parts/WorkspaceBackendRpc/WorkspaceBackendRpc.ts'

class MockWebSocket {
  readonly sent: string[] = []
  onclose: ((event: unknown) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  onmessage: ((event: unknown) => void) | null = null
  onopen: ((event: unknown) => void) | null = null

  close(): void {}

  send(value: string): void {
    this.sent.push(value)
  }
}

void test('carries concurrent JSON-RPC requests over one WebSocket', async () => {
  const socket = new MockWebSocket()
  const rpc = create('ws://127.0.0.1', () => socket)
  socket.onopen?.({})

  const first = rpc.invoke('FileSystem.readFile', '/one', 'base64')
  const second = rpc.invoke('FileSystem.readFile', '/two', 'base64')
  await Promise.resolve()
  deepStrictEqual(
    socket.sent.map((value) => JSON.parse(value)),
    [
      {
        id: 1,
        jsonrpc: '2.0',
        method: 'FileSystem.readFile',
        params: ['/one', 'base64'],
      },
      {
        id: 2,
        jsonrpc: '2.0',
        method: 'FileSystem.readFile',
        params: ['/two', 'base64'],
      },
    ],
  )

  socket.onmessage?.({
    data: JSON.stringify({ id: 2, jsonrpc: '2.0', result: 'two' }),
  })
  socket.onmessage?.({
    data: JSON.stringify({ id: 1, jsonrpc: '2.0', result: 'one' }),
  })
  strictEqual(await first, 'one')
  strictEqual(await second, 'two')
})

void test('reports a coded unexpected close with the WebSocket close reason', async () => {
  const socket = new MockWebSocket()
  const rpc = create('ws://127.0.0.1', () => socket)
  socket.onopen?.({})
  const request = rpc.invoke('FileSystem.stat', '/tmp')
  await Promise.resolve()
  socket.onclose?.({ code: 1011, reason: 'remote backend crashed' })
  await rejects(request, (error: NodeJS.ErrnoException) => {
    strictEqual(
      error.message,
      'Remote workspace backend WebSocket closed (close code 1011: remote backend crashed)',
    )
    strictEqual(error.code, 'E_REMOTE_BACKEND_WEBSOCKET_CLOSED')
    return true
  })
})

void test('explains an abnormal WebSocket close without a server reason', async () => {
  const socket = new MockWebSocket()
  const rpc = create('ws://127.0.0.1', () => socket)
  const request = rpc.invoke('FileSystem.stat', '/tmp')
  socket.onclose?.({ code: 1006, reason: '' })
  await rejects(request, (error: NodeJS.ErrnoException) => {
    strictEqual(
      error.message,
      'Remote workspace backend WebSocket closed (close code 1006: the network connection was lost without a close frame)',
    )
    strictEqual(error.code, 'E_REMOTE_BACKEND_WEBSOCKET_CLOSED')
    return true
  })
})

void test('reports a coded WebSocket connection error with transport details', async () => {
  const socket = new MockWebSocket()
  const rpc = create('ws://127.0.0.1', () => socket)
  const request = rpc.invoke('FileSystem.stat', '/tmp')
  socket.onerror?.({
    error: new Error('Received unexpected server response: 503'),
    message: 'WebSocket connection failed',
  })
  await rejects(request, (error: NodeJS.ErrnoException) => {
    strictEqual(
      error.message,
      'Remote workspace backend WebSocket failed: Received unexpected server response: 503',
    )
    strictEqual(error instanceof RemoteSshError, true)
    strictEqual(error.code, 'E_REMOTE_BACKEND_WEBSOCKET_ERROR')
    return true
  })
})

void test('preserves remote errno codes', async () => {
  const socket = new MockWebSocket()
  const rpc = create('ws://127.0.0.1', () => socket)
  socket.onopen?.({})
  const request = rpc.invoke('FileSystem.readFile', '/missing')
  socket.onmessage?.({
    data: JSON.stringify({
      error: { code: -32_603, data: { code: 'ENOENT' }, message: 'missing' },
      id: 1,
      jsonrpc: '2.0',
    }),
  })
  await rejects(request, (error: NodeJS.ErrnoException) => {
    strictEqual(error.message, 'missing')
    strictEqual(error.code, 'ENOENT')
    return true
  })
})

void test('reports a coded request timeout', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const socket = new MockWebSocket()
  const rpc = create('ws://127.0.0.1', () => socket)
  socket.onopen?.({})
  const request = rpc.invoke('FileSystem.stat', '/tmp')
  await Promise.resolve()
  context.mock.timers.tick(120_000)
  await rejects(request, (error: NodeJS.ErrnoException) => {
    strictEqual(
      error.message,
      'Remote workspace backend operation timed out after 120 seconds',
    )
    strictEqual(error.code, 'E_REMOTE_BACKEND_REQUEST_TIMEOUT')
    return true
  })
})

void test('codes invalid backend responses and retains the cause', async () => {
  const socket = new MockWebSocket()
  const rpc = create('ws://127.0.0.1', () => socket)
  socket.onopen?.({})
  const request = rpc.invoke('FileSystem.stat', '/tmp')
  await Promise.resolve()
  socket.onmessage?.({ data: 'invalid json' })
  await rejects(request, (error: RemoteSshError) => {
    strictEqual(error.code, 'E_REMOTE_BACKEND_INVALID_RESPONSE')
    strictEqual(error.cause instanceof SyntaxError, true)
    return true
  })
})

void test('codes disposal and requests after disposal', async () => {
  const socket = new MockWebSocket()
  const rpc = create('ws://127.0.0.1', () => socket)
  socket.onopen?.({})
  const request = rpc.invoke('FileSystem.stat', '/tmp')
  await Promise.resolve()
  rpc.dispose()
  await rejects(request, { code: 'E_REMOTE_BACKEND_CONNECTION_DISPOSED' })
  await rejects(rpc.invoke('FileSystem.stat', '/tmp'), {
    code: 'E_REMOTE_BACKEND_CONNECTION_CLOSED',
  })
})

void test('assigns a fallback code to backend errors without a code', async () => {
  const socket = new MockWebSocket()
  const rpc = create('ws://127.0.0.1', () => socket)
  socket.onopen?.({})
  const request = rpc.invoke('FileSystem.stat', '/tmp')
  await Promise.resolve()
  socket.onmessage?.({
    data: JSON.stringify({ error: { message: 'failed' }, id: 1 }),
  })
  await rejects(request, { code: 'E_REMOTE_BACKEND_REQUEST_FAILED' })
})

void test(
  'bounds a WebSocket handshake that never opens',
  { timeout: 1000 },
  async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] })
    const socket = new MockWebSocket()
    const rpc = create('ws://127.0.0.1', () => socket)
    const request = rpc.invoke('FileSystem.stat', '/tmp')
    context.mock.timers.tick(10_000)
    await rejects(request, { code: 'E_REMOTE_BACKEND_CONNECTION_TIMEOUT' })
  },
)
