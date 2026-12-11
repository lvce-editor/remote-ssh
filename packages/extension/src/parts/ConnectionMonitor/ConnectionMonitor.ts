import type { NotificationType } from '@lvce-editor/api'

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

export interface ConnectionMonitorDependencies {
  readonly endProgress: (id: number) => Promise<void>
  readonly log: (message: string) => Promise<void>
  readonly notify: (type: NotificationType, message: string) => Promise<void>
  readonly now: () => number
  readonly refreshBackend: (workspaceUri: string) => Promise<void>
  readonly retryDelay: () => Promise<void>
  readonly startProgress: (message: string) => Promise<number | undefined>
  readonly updateProgress: (id: number, message: string) => Promise<void>
  readonly waitForState: (
    workspaceUri: string,
    version: number,
  ) => Promise<unknown>
}

const statuses = new Set<string>([
  'connected',
  'disconnected',
  'disposed',
  'reconnecting',
])

const watcherTokens = new Map<string, symbol>()

export const reconnectingMessage = 'Disconnected. Attempting to reconnect…'

export const parseState = (value: unknown): ConnectionState => {
  const state = value as Partial<ConnectionState> | undefined
  if (
    !state ||
    typeof state.status !== 'string' ||
    !statuses.has(state.status) ||
    typeof state.version !== 'number'
  ) {
    throw new TypeError('Remote SSH returned an invalid connection state')
  }
  return {
    attempt: typeof state.attempt === 'number' ? state.attempt : 0,
    error: typeof state.error === 'string' ? state.error : '',
    maxAttempts: typeof state.maxAttempts === 'number' ? state.maxAttempts : 0,
    status: state.status,
    version: state.version,
  }
}

export const getReconnectingMessage = (state: ConnectionState): string => {
  if (state.attempt > 0 && state.maxAttempts > 0) {
    return `${reconnectingMessage} (attempt ${state.attempt} of ${state.maxAttempts})`
  }
  return reconnectingMessage
}

interface MonitorSession {
  readonly dependencies: ConnectionMonitorDependencies
  disconnectedAt: number | undefined
  lastAttempt: number
  progressId: number | undefined
  readonly workspaceUri: string
}

const withDetail = (message: string, detail: string): string => {
  return detail ? `${message}: ${detail}` : message
}

const endProgress = async (session: MonitorSession): Promise<void> => {
  const id = session.progressId
  if (id === undefined) {
    return
  }
  session.progressId = undefined
  try {
    await session.dependencies.endProgress(id)
  } catch {
    // Progress is optional and must not stop connection monitoring.
  }
}

const startProgress = async (
  session: MonitorSession,
  message: string,
): Promise<void> => {
  try {
    session.progressId = await session.dependencies.startProgress(message)
  } catch {
    session.progressId = undefined
  }
}

const getAttemptMessage = (
  workspaceUri: string,
  state: ConnectionState,
): string => {
  const message = `Reconnecting to SSH workspace ${workspaceUri} (attempt ${state.attempt} of ${state.maxAttempts})`
  if (state.attempt > 1 && state.error) {
    return `${message}; previous attempt failed: ${state.error}`
  }
  return message
}

const handleReconnecting = async (
  session: MonitorSession,
  state: ConnectionState,
): Promise<void> => {
  const { dependencies, workspaceUri } = session
  const message = getReconnectingMessage(state)
  if (session.disconnectedAt === undefined) {
    session.disconnectedAt = dependencies.now()
    session.lastAttempt = -1
    await dependencies.log(
      withDetail(
        `Lost connection to SSH workspace ${workspaceUri}`,
        state.error,
      ),
    )
    await startProgress(session, message)
  } else if (session.progressId !== undefined) {
    await dependencies.updateProgress(session.progressId, message)
  }
  if (state.attempt <= 0 || state.attempt === session.lastAttempt) {
    return
  }
  session.lastAttempt = state.attempt
  await dependencies.log(getAttemptMessage(workspaceUri, state))
}

const handleConnected = async (session: MonitorSession): Promise<void> => {
  const { dependencies, disconnectedAt, workspaceUri } = session
  await endProgress(session)
  if (disconnectedAt === undefined) {
    // The initial connection is not a reconnection.
    return
  }
  session.disconnectedAt = undefined
  const elapsed = Math.round(dependencies.now() - disconnectedAt)
  try {
    await dependencies.refreshBackend(workspaceUri)
  } catch {
    // New process connections request the current backend themselves.
  }
  await dependencies.log(
    `Reconnected to SSH workspace ${workspaceUri} in ${elapsed} ms`,
  )
}

const handleDisconnected = async (
  session: MonitorSession,
  state: ConnectionState,
): Promise<void> => {
  await endProgress(session)
  session.disconnectedAt = undefined
  const message = withDetail(
    'Lost connection to the SSH host and could not reconnect',
    state.error,
  )
  await session.dependencies.log(`ERROR: ${message}`)
  await session.dependencies.notify('error', message)
}

// Returns false once the workspace connection has been disposed.
const handleState = async (
  session: MonitorSession,
  state: ConnectionState,
): Promise<boolean> => {
  switch (state.status) {
    case 'connected':
      await handleConnected(session)
      return true
    case 'disconnected':
      await handleDisconnected(session, state)
      return true
    case 'disposed':
      return false
    case 'reconnecting':
      await handleReconnecting(session, state)
      return true
  }
}

const readState = async (
  session: MonitorSession,
  version: number,
): Promise<ConnectionState | undefined> => {
  try {
    return parseState(
      await session.dependencies.waitForState(session.workspaceUri, version),
    )
  } catch {
    return undefined
  }
}

const run = async (
  workspaceUri: string,
  token: symbol,
  dependencies: ConnectionMonitorDependencies,
): Promise<void> => {
  const isActive = (): boolean => watcherTokens.get(workspaceUri) === token
  const session: MonitorSession = {
    dependencies,
    disconnectedAt: undefined,
    lastAttempt: -1,
    progressId: undefined,
    workspaceUri,
  }
  let version = 0
  try {
    while (isActive()) {
      const state = await readState(session, version)
      if (!isActive()) {
        return
      }
      if (!state) {
        await dependencies.retryDelay()
        continue
      }
      ;({ version } = state)
      if (!(await handleState(session, state))) {
        return
      }
    }
  } finally {
    await endProgress(session)
    if (watcherTokens.get(workspaceUri) === token) {
      watcherTokens.delete(workspaceUri)
    }
  }
}

// Resolves when monitoring ends; monitoring errors are never surfaced.
export const watch = async (
  workspaceUri: string,
  dependencies: ConnectionMonitorDependencies,
): Promise<void> => {
  if (watcherTokens.has(workspaceUri)) {
    return
  }
  const token = Symbol(workspaceUri)
  watcherTokens.set(workspaceUri, token)
  try {
    await run(workspaceUri, token, dependencies)
  } catch {
    // Monitoring is best effort; requests still reconnect on demand.
  }
}

export const stop = (): void => {
  watcherTokens.clear()
}

export const stopWorkspace = (workspaceUri: string): void => {
  watcherTokens.delete(workspaceUri)
}

export const isWatching = (workspaceUri: string): boolean => {
  return watcherTokens.has(workspaceUri)
}
