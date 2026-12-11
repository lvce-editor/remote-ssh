export type ConnectionStatus =
  | 'connected'
  | 'disconnected'
  | 'disposed'
  | 'reconnecting'

export interface ConnectionState {
  readonly attempt: number
  readonly error: string
  readonly maxAttempts: number
  readonly status: ConnectionStatus
  readonly version: number
}

type ConnectionStateUpdate = Partial<Omit<ConnectionState, 'version'>> & {
  readonly status: ConnectionStatus
}

const initialState: ConnectionState = {
  attempt: 0,
  error: '',
  maxAttempts: 0,
  status: 'connected',
  version: 0,
}

const states = new Map<string, ConnectionState>()
const waiters = new Map<string, Set<(state: ConnectionState) => void>>()
// Versions are unique across hosts and resets, so a stale watcher never
// mistakes a newer state for the one it has already seen.
const counter = { version: 0 }

export const get = (identity: string): ConnectionState => {
  return states.get(identity) || initialState
}

const notify = (identity: string, state: ConnectionState): void => {
  const identityWaiters = waiters.get(identity)
  if (!identityWaiters) {
    return
  }
  waiters.delete(identity)
  for (const resolve of identityWaiters) {
    resolve(state)
  }
}

export const set = (
  identity: string,
  update: ConnectionStateUpdate,
): ConnectionState => {
  const state: ConnectionState = {
    attempt: update.attempt ?? 0,
    error: update.error ?? '',
    maxAttempts: update.maxAttempts ?? 0,
    status: update.status,
    version: ++counter.version,
  }
  states.set(identity, state)
  notify(identity, state)
  return state
}

// Long poll: resolves with the current state as soon as it differs from the
// version the caller has already observed.
export const waitForChange = (
  identity: string,
  version: number,
): Promise<ConnectionState> => {
  const state = get(identity)
  if (state.version !== version) {
    return Promise.resolve(state)
  }
  return new Promise((resolve) => {
    let identityWaiters = waiters.get(identity)
    if (!identityWaiters) {
      identityWaiters = new Set()
      waiters.set(identity, identityWaiters)
    }
    identityWaiters.add(resolve)
  })
}

export const dispose = (identity: string): void => {
  set(identity, { status: 'disposed' })
  states.delete(identity)
}

export const clear = (): void => {
  const identities = new Set([...states.keys(), ...waiters.keys()])
  for (const identity of identities) {
    dispose(identity)
  }
}
