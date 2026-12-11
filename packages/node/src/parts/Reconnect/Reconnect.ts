import { RemoteSshError } from '../RemoteSshError/RemoteSshError.ts'

// Delay before each reconnection attempt. The first attempt starts
// immediately; later attempts back off to give the network time to recover.
export const reconnectDelays: readonly number[] = [
  0, 1000, 2000, 5000, 10_000, 20_000, 30_000, 30_000, 30_000, 30_000,
]

// Retrying cannot fix these failures; they need the user to act.
const permanentErrorCodes = new Set([
  'E_SSH_AUTHENTICATION_FAILED',
  'E_SSH_HOST_KEY_FAILED',
  'E_SSH_INSTALL_FAILED',
  'E_SSH_SERVER_VERSION_NOT_FOUND',
])

export const isRetryable = (error: unknown): boolean => {
  return !(
    error instanceof RemoteSshError && permanentErrorCodes.has(error.code)
  )
}

export type Wait = (milliseconds: number, signal: AbortSignal) => Promise<void>

const getAbortError = (signal: AbortSignal): Error => {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('Remote SSH reconnection was cancelled')
}

const wait: Wait = (milliseconds, signal) => {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(getAbortError(signal))
      return
    }
    const handleAbort = (): void => {
      clearTimeout(timeout)
      reject(getAbortError(signal))
    }
    const timeout = setTimeout(() => {
      signal.removeEventListener('abort', handleAbort)
      resolve()
    }, milliseconds)
    signal.addEventListener('abort', handleAbort, { once: true })
  })
}

export interface ReconnectOptions<T> {
  readonly connect: () => Promise<T>
  readonly delays?: readonly number[]
  readonly onAttempt: (attempt: number, maxAttempts: number) => void
  readonly onRetry?: (error: unknown) => void
  readonly signal: AbortSignal
  readonly wait?: Wait
}

export const reconnect = async <T>({
  connect,
  delays = reconnectDelays,
  onAttempt,
  onRetry = (): void => {},
  signal,
  wait: waitBeforeAttempt = wait,
}: ReconnectOptions<T>): Promise<T> => {
  const maxAttempts = delays.length
  for (let attempt = 1; ; attempt++) {
    const delay = delays[attempt - 1]
    if (delay > 0) {
      await waitBeforeAttempt(delay, signal)
    }
    signal.throwIfAborted()
    onAttempt(attempt, maxAttempts)
    try {
      return await connect()
    } catch (error) {
      if (signal.aborted || attempt >= maxAttempts || !isRetryable(error)) {
        throw error
      }
      onRetry(error)
    }
  }
}
