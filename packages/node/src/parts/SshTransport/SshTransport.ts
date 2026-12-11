import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { RemoteLocation } from '../RemoteSshUri/RemoteSshUri.ts'
import * as BackendRouter from '../BackendRouter/BackendRouter.ts'
import * as ConnectionError from '../ConnectionError/ConnectionError.ts'
import { ConnectionSession } from '../ConnectionSession/ConnectionSession.ts'
import * as ConnectionState from '../ConnectionState/ConnectionState.ts'
import * as Reconnect from '../Reconnect/Reconnect.ts'
import { RemoteSshError } from '../RemoteSshError/RemoteSshError.ts'
import * as ServerCompatibility from '../ServerCompatibility/ServerCompatibility.ts'
import { installServer } from '../ServerInstaller/ServerInstaller.ts'
import {
  manifest,
  type ServerManifest,
} from '../ServerManifest/ServerManifest.ts'
import * as SshProcessRegistry from '../SshProcessRegistry/SshProcessRegistry.ts'
import * as WorkspaceBackendRpc from '../WorkspaceBackendRpc/WorkspaceBackendRpc.ts'

interface ReadyMessage {
  readonly arch: string
  readonly backend: {
    readonly port: number
    readonly token: string
  }
  readonly capabilities: readonly string[]
  readonly clientVersion: string
  readonly platform: string
  readonly protocolVersion: number
  readonly type: 'ready'
  readonly version: string
}

export interface OpenRequest {
  readonly kind: 'file' | 'folder'
  readonly path: string
}

interface OpenMessage extends OpenRequest {
  readonly type: 'open'
}

export interface Connection {
  readonly dispose?: () => Promise<void>
  readonly forwardPort: (
    workspacePath: string,
    remotePort: number,
  ) => Promise<ForwardedPort>
  readonly getForwardedPorts: (
    workspacePath: string,
  ) => Promise<readonly ForwardedPort[]>
  readonly getWorkspaceBackend: () => Promise<WorkspaceBackend>
  readonly invokeBackend: (
    type: string,
    method: string,
    params: readonly unknown[],
  ) => Promise<unknown>
  readonly stopForwardPort: (
    workspacePath: string,
    remotePort: number,
  ) => Promise<void>
  readonly waitForOpenRequest: () => Promise<OpenRequest>
}

export interface ForwardedPort {
  readonly localPort: number
  readonly remotePort: number
}

export interface WorkspaceBackend {
  readonly token: string
  readonly url: string
  readonly workspacePath?: string
}

export type InvokeBackend = (
  location: RemoteLocation,
  type: string,
  method: string,
  ...params: readonly unknown[]
) => Promise<unknown>

const connectedMarker = '__LVCE_REMOTE_SSH_CONNECTED__'
const serverStartingMarker = '__LVCE_REMOTE_SSH_STARTING__'
const remoteLogPath = `${process.env.LVCE_REMOTE_SSH_REMOTE_ROOT || '$HOME/.lvce-server'}/run/server-${manifest.serverVersion}.log`

const installRequiredMarker = '__LVCE_REMOTE_SSH_INSTALL_REQUIRED__'
const installedServerMarker = '__LVCE_REMOTE_SSH_USING_INSTALLED__'
const sshExecutable =
  process.platform === 'win32'
    ? 'C:\\Windows\\System32\\OpenSSH\\ssh.exe'
    : '/usr/bin/ssh'

type OnClose = (error?: Error) => void

interface ConnectionSetup {
  readonly controller: AbortController
  // Set once the connection has been delivered to its users. Only losing an
  // established connection starts an automatic reconnection.
  established: boolean
  readonly operationIds: Set<number>
  promise: Promise<Connection>
  settled: boolean
}

const connections = new Map<string, ConnectionSetup>()
const connectionProgress = new Map<string, string>()
const state = { nextConnectionId: 1, updateMode: 'background' }

export const configure = (updateMode: unknown): void => {
  state.updateMode = updateMode === 'foreground' ? 'foreground' : 'background'
}

const setConnectionProgress = (
  location: RemoteLocation,
  message: string,
): void => {
  connectionProgress.set(location.identity, message)
}

export const getConnectionProgress = (location: RemoteLocation): string => {
  return connectionProgress.get(location.identity) || ''
}

class InstallRequiredError extends Error {}

const getInstallProgressMessage = (
  selectedManifest: ServerManifest,
): string => {
  return `Installing the LVCE Editor server… (${selectedManifest.serverVersion})`
}

const escapeShell = (value: string): string => {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

const getPortArgs = (location: RemoteLocation): readonly string[] => {
  return location.port ? ['-p', location.port] : []
}

const getRemoteCommand = (
  selectedManifest: ServerManifest = manifest,
  allowCompatible = false,
): string => {
  const configuredRoot = process.env.LVCE_REMOTE_SSH_REMOTE_ROOT
  const root = configuredRoot
    ? escapeShell(configuredRoot)
    : '"$HOME/.lvce-server"'
  const configuredBackend = process.env.LVCE_REMOTE_SSH_BACKEND_SCRIPT
  const backendEnvironment = configuredBackend
    ? ` LVCE_REMOTE_SSH_BACKEND_SCRIPT=${escapeShell(configuredBackend)}`
    : ''
  const discovery = allowCompatible
    ? `if [ -x "$runtime" ] && [ ! -f "$server" ]; then installed="$("$runtime" -e ${escapeShell(ServerCompatibility.discoveryScript)} "$root" ${escapeShell(selectedManifest.serverVersion)} 2>/dev/null)"; if [ -n "$installed" ]; then server="$root/servers/$installed/lvce-remote-ssh-server.mjs"; printf '${installedServerMarker}\\n'; fi; fi; `
    : ''
  return `printf '${connectedMarker}\\n'; root=${root}; runtime="$root/runtimes/${selectedManifest.nodeVersion}/bin/node"; server="$root/servers/${selectedManifest.serverVersion}/lvce-remote-ssh-server.mjs"; ${discovery}if [ -x "$runtime" ] && [ -f "$server" ]; then printf '${serverStartingMarker}\\n'; LVCE_REMOTE_SSH_ROOT="$root" LVCE_REMOTE_SSH_CLIENT_VERSION=${escapeShell(selectedManifest.serverVersion)}${backendEnvironment} exec "$runtime" "$server" connect-or-start; else printf '${installRequiredMarker}\\n'; exit 86; fi`
}

const getControlPath = (location: RemoteLocation): string => {
  const hash = createHash('sha256')
    .update(location.identity)
    .digest('hex')
    .slice(0, 16)
  return path.join(
    tmpdir(),
    `lvce-remote-ssh-${process.pid}-${hash}-${state.nextConnectionId++}.sock`,
  )
}

const getSshArgs = (
  location: RemoteLocation,
  controlPath = getControlPath(location),
  allowCompatible = false,
): readonly string[] => {
  return [
    '-M',
    '-S',
    controlPath,
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    // Keep the master in the registered child instead of forking an orphan.
    'ControlPersist=no',
    '-o',
    'ForkAfterAuthentication=no',
    '-o',
    'StdinNull=no',
    '-o',
    'ConnectTimeout=10',
    // Detect a silently dropped network within about a minute so the
    // connection can be re-established instead of hanging.
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=4',
    '-o',
    'StrictHostKeyChecking=accept-new',
    ...getPortArgs(location),
    '--',
    location.target,
    getRemoteCommand(manifest, allowCompatible),
  ]
}

const getAvailablePort = async (): Promise<number> => {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw new Error('Failed to allocate a local Remote SSH forwarding port')
  }
  const { port } = address
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  )
  return port
}

const validatePort = (port: number): void => {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new TypeError('Remote port must be between 1 and 65535')
  }
}

const addForward = async (
  location: RemoteLocation,
  controlPath: string,
  localPort: number,
  remotePort: number,
): Promise<void> => {
  const child = SshProcessRegistry.register(
    spawn(
      sshExecutable,
      [
        '-S',
        controlPath,
        '-O',
        'forward',
        '-o',
        'ExitOnForwardFailure=yes',
        '-L',
        `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
        '--',
        location.target,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    ),
  )
  const stderr: Buffer[] = []
  child.stderr.on('data', (chunk: Buffer) => {
    stderr.push(chunk)
  })
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  if (code !== 0) {
    throw new Error(
      Buffer.concat(stderr).toString('utf8').trim() ||
        `Failed to forward the remote workspace backend (status ${code})`,
    )
  }
}

const runForwardControl = async (
  controlPath: string,
  target: string,
  operation: 'cancel' | 'forward',
  localPort: number,
  remotePort: number,
): Promise<void> => {
  const child = SshProcessRegistry.register(
    spawn(
      sshExecutable,
      [
        '-S',
        controlPath,
        '-O',
        operation,
        '-o',
        'ExitOnForwardFailure=yes',
        '-L',
        `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
        '--',
        target,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    ),
  )
  const stderr: Buffer[] = []
  child.stderr.on('data', (chunk: Buffer) => {
    stderr.push(chunk)
  })
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  if (code !== 0) {
    throw new Error(
      Buffer.concat(stderr).toString('utf8').trim() ||
        `Failed to ${operation} Remote SSH port ${remotePort} (status ${code})`,
    )
  }
}

const stopMaster = async (
  controlPath: string,
  target: string,
): Promise<void> => {
  // Failed attempts must not leave the persistent master (and its forwarding ports) alive.
  const child = spawn(
    sshExecutable,
    ['-S', controlPath, '-O', 'exit', '--', target],
    {
      killSignal: 'SIGKILL',
      stdio: 'ignore',
      timeout: 3000,
    },
  )
  await new Promise<void>((resolve) => {
    child.once('error', () => resolve())
    child.once('close', () => resolve())
  })
  await rm(controlPath, { force: true })
}

class RemoteConnection implements Connection {
  private buffer = ''
  private closed = false
  private isReady = false
  private usingInstalled = false
  private stage: ConnectionError.Stage = 'connect'
  private closeError: Error | undefined
  private readonly backendRpcs = new Map<
    string,
    WorkspaceBackendRpc.WorkspaceBackendRpc
  >()
  private readonly child: ChildProcessWithoutNullStreams
  private readonly childClosed: Promise<void>
  private childHasClosed = false
  private resolveChildClosed: () => void = () => {}
  private readonly controlPath: string
  private readonly localPort: number
  private readonly location: RemoteLocation
  private readonly onClose: OnClose
  private readonly onProgress: (message: string) => void
  private readonly signal: AbortSignal
  private readonly handleAbort: () => void
  private readonly openRequests: OpenRequest[] = []
  private readonly openRequestWaiters: Array<{
    readonly reject: (error: Error) => void
    readonly resolve: (request: OpenRequest) => void
  }> = []
  private readyReject: (error: Error) => void = () => {}
  private readyResolve: () => void = () => {}
  private readonly ready: Promise<void>
  private readonly readyTimeout: NodeJS.Timeout
  private readonly stderr: Buffer[] = []
  private readonly forwardedPorts = new Map<
    number,
    {
      owners: Set<string>
      readonly forwarding: Promise<ForwardedPort>
      stopping?: Promise<void>
    }
  >()
  private readonly allowCompatible: boolean
  private workspaceBackend: WorkspaceBackend | undefined

  version = manifest.serverVersion

  constructor(
    child: ChildProcessWithoutNullStreams,
    location: RemoteLocation,
    controlPath: string,
    localPort: number,
    onClose: OnClose,
    onProgress: (message: string) => void,
    signal: AbortSignal,
    allowCompatible = false,
  ) {
    this.allowCompatible = allowCompatible
    this.child = child
    this.childClosed = new Promise((resolve) => {
      this.resolveChildClosed = resolve
    })
    this.location = location
    this.controlPath = controlPath
    this.localPort = localPort
    this.onClose = onClose
    this.onProgress = onProgress
    this.signal = signal
    this.ready = new Promise((resolve, reject) => {
      this.readyResolve = resolve
      this.readyReject = reject
    })
    this.readyTimeout = setTimeout(() => {
      this.close(new Error('Remote SSH server handshake timed out'))
      child.kill()
    }, 30_000)
    this.handleAbort = (): void => {
      this.close(new Error('Remote SSH workspace setup was cancelled'))
      child.kill('SIGTERM')
    }
    if (signal.aborted) {
      this.handleAbort()
    } else {
      signal.addEventListener('abort', this.handleAbort, { once: true })
    }
    child.stdout.on('data', (chunk: Buffer) => this.handleData(chunk))
    child.stderr.on('data', (chunk: Buffer) => {
      this.stderr.push(chunk)
    })
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') {
        this.close(error)
      }
    })
    child.once('error', (error) => this.close(error))
    child.once('close', (code) => {
      const stderr = Buffer.concat(this.stderr).toString('utf8').trim()
      const suffix = code === null ? '' : ` (status ${code})`
      this.close(new Error(stderr || `Remote SSH connection closed${suffix}`))
      this.childHasClosed = true
      this.resolveChildClosed()
    })
  }

  private close(error: Error, failed = false): void {
    if (this.closed) {
      return
    }
    this.closed = true
    if (this.usingInstalled && !this.isReady && !this.signal.aborted) {
      error = new InstallRequiredError(
        'Installed Remote SSH server is unavailable',
      )
    }
    if (
      !(error instanceof InstallRequiredError) &&
      !(error instanceof RemoteSshError)
    ) {
      error = ConnectionError.create(
        this.location.target,
        this.stage,
        error,
        remoteLogPath,
      )
    }
    this.closeError = error
    clearTimeout(this.readyTimeout)
    this.signal.removeEventListener('abort', this.handleAbort)
    this.readyReject(error)
    this.disposeBackendRpcs()
    for (const waiter of this.openRequestWaiters) {
      waiter.reject(error)
    }
    this.openRequestWaiters.length = 0
    if (this.isReady) {
      this.onClose(error)
    }
    if (failed || !this.isReady) {
      void stopMaster(this.controlPath, this.location.target).catch(() => {})
    }
  }

  private handleData(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8')
    while (true) {
      const index = this.buffer.indexOf('\n')
      if (index === -1) {
        return
      }
      const line = this.buffer.slice(0, index)
      this.buffer = this.buffer.slice(index + 1)
      if (line) {
        this.handleLine(line)
      }
    }
  }

  private isCompatibleVersion(version: string): boolean {
    return (
      version === manifest.serverVersion ||
      (this.allowCompatible &&
        ServerCompatibility.isCompatible(version, manifest.serverVersion))
    )
  }

  private getIncompatibleError(version: string): Error {
    if (this.allowCompatible && version !== manifest.serverVersion)
      return new InstallRequiredError(
        'Installed Remote SSH server is incompatible',
      )
    return new Error('Remote SSH server protocol is incompatible')
  }

  private handleLine(line: string): void {
    type ServerMessage = OpenMessage | ReadyMessage
    if (this.closed) {
      return
    }
    if (line === installedServerMarker) {
      this.usingInstalled = true
      return
    }
    if (line === connectedMarker) {
      this.stage = 'start'
      return
    }
    if (line === serverStartingMarker) {
      this.onProgress('Starting the LVCE Editor server on the Remote SSH host…')
      return
    }
    if (line === installRequiredMarker) {
      this.onProgress(getInstallProgressMessage(manifest))
      this.close(new InstallRequiredError(installRequiredMarker))
      return
    }
    let value: ServerMessage
    try {
      value = JSON.parse(line) as ServerMessage
    } catch {
      if (this.isReady) {
        this.close(new Error('Remote SSH server returned invalid JSON'))
        this.child.kill()
      }
      return
    }
    if (!value || typeof value !== 'object') {
      this.close(new Error('Remote SSH server returned an invalid message'))
      this.child.kill()
      return
    }
    if (value.type === 'open') {
      if (
        !this.isReady ||
        (value.kind !== 'file' && value.kind !== 'folder') ||
        typeof value.path !== 'string' ||
        !path.isAbsolute(value.path) ||
        value.path.includes('\0')
      ) {
        this.close(
          new Error('Remote SSH server returned an invalid open request'),
        )
        this.child.kill()
        return
      }
      this.handleOpenRequest({ kind: value.kind, path: value.path })
      return
    }
    if (
      value.type !== 'ready' ||
      value.protocolVersion !== manifest.protocolVersion ||
      !this.isCompatibleVersion(value.version) ||
      value.clientVersion !== manifest.serverVersion ||
      value.platform !== 'linux' ||
      (value.arch !== 'x64' && value.arch !== 'arm64') ||
      !Array.isArray(value.capabilities) ||
      !value.capabilities.includes('fileSystemProcess') ||
      !value.capabilities.includes('remoteCli') ||
      !value.capabilities.includes('workspaceBackend') ||
      !value.backend ||
      !Number.isSafeInteger(value.backend.port) ||
      typeof value.backend.token !== 'string'
    ) {
      this.close(this.getIncompatibleError(value.version))
      this.child.kill()
      return
    }
    this.version = value.version
    void this.handleReady(value)
  }

  private handleOpenRequest(request: OpenRequest): void {
    const waiter = this.openRequestWaiters.shift()
    if (waiter) {
      waiter.resolve(request)
      return
    }
    this.openRequests.push(request)
  }

  private async handleReady(value: ReadyMessage): Promise<void> {
    try {
      this.stage = 'forward'
      await addForward(
        this.location,
        this.controlPath,
        this.localPort,
        value.backend.port,
      )
      if (this.closed) {
        return
      }
      this.workspaceBackend = {
        token: value.backend.token,
        url: `ws://127.0.0.1:${this.localPort}`,
      }
      this.stage = 'session'
      this.isReady = true
      this.onProgress('Opening the workspace on the Remote SSH host…')
      clearTimeout(this.readyTimeout)
      this.readyResolve()
    } catch (error) {
      this.close(error instanceof Error ? error : new Error(String(error)))
      this.child.kill()
    }
  }

  async dispose(): Promise<void> {
    if (!this.closed) {
      this.handleAbort()
    }
    let timeout: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      this.childClosed,
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, 5000)
      }),
    ])
    if (timeout) {
      clearTimeout(timeout)
    }
    if (this.childHasClosed) {
      return
    }

    this.child.kill('SIGKILL')
    await this.childClosed
  }

  disposeBackendRpcs(): void {
    for (const rpc of this.backendRpcs.values()) rpc.dispose()
    this.backendRpcs.clear()
  }

  async waitUntilReady(): Promise<void> {
    await this.ready
  }

  async getWorkspaceBackend(): Promise<WorkspaceBackend> {
    await this.ready
    if (this.closeError) {
      throw this.closeError
    }
    if (!this.workspaceBackend) {
      throw new Error('Remote workspace backend is unavailable')
    }
    return this.workspaceBackend
  }

  async invokeBackend(
    type: string,
    method: string,
    params: readonly unknown[],
  ): Promise<unknown> {
    await this.ready
    const backend = await this.getWorkspaceBackend()
    let rpc = this.backendRpcs.get(type)
    if (!rpc) {
      const url = new URL(`/websocket/${encodeURIComponent(type)}`, backend.url)
      url.searchParams.set('token', backend.token)
      const createdRpc = WorkspaceBackendRpc.create(url.href, undefined, () => {
        if (this.backendRpcs.get(type) === createdRpc) {
          this.backendRpcs.delete(type)
        }
      })
      rpc = createdRpc
      this.backendRpcs.set(type, rpc)
    }
    try {
      return await rpc.invoke(method, ...params)
    } catch (error) {
      if (this.closeError) {
        throw this.closeError
      }
      if (
        error instanceof RemoteSshError &&
        /^E_REMOTE_BACKEND_(WEBSOCKET|CONNECTION|REQUEST_TIMEOUT|INVALID_RESPONSE)/.test(
          error.code,
        )
      ) {
        if (this.backendRpcs.get(type) === rpc) {
          this.backendRpcs.delete(type)
        }
        rpc.dispose()
        const stderr = Buffer.concat(this.stderr).toString('utf8').trim()
        const detail = stderr
          ? new Error(`${error.message}. SSH: ${stderr}`, { cause: error })
          : error
        const connectionError = ConnectionError.create(
          this.location.target,
          'backend',
          detail,
          remoteLogPath,
        )
        this.close(connectionError, true)
        this.child.kill()
        throw connectionError
      }
      // Missing files and other application errors must not cancel concurrent
      // requests or discard the shared SSH connection.
      throw error
    }
  }

  async waitForOpenRequest(): Promise<OpenRequest> {
    await this.ready
    const request = this.openRequests.shift()
    if (request) {
      return request
    }
    return new Promise((resolve, reject) => {
      this.openRequestWaiters.push({ reject, resolve })
    })
  }

  async forwardPort(
    workspacePath: string,
    remotePort: number,
  ): Promise<ForwardedPort> {
    validatePort(remotePort)
    if (this.closed) {
      throw (
        this.closeError ||
        new Error('Remote SSH workspace connection is closed')
      )
    }
    const existing = this.forwardedPorts.get(remotePort)
    if (existing) {
      if (existing.stopping) {
        await existing.stopping
        return this.forwardPort(workspacePath, remotePort)
      }
      existing.owners.add(workspacePath)
      return existing.forwarding
    }
    const forwarding = (async (): Promise<ForwardedPort> => {
      const localPort = await getAvailablePort()
      await runForwardControl(
        this.controlPath,
        this.location.target,
        'forward',
        localPort,
        remotePort,
      )
      return { localPort, remotePort }
    })()
    const owners = new Set([workspacePath])
    this.forwardedPorts.set(remotePort, { forwarding, owners })
    try {
      return await forwarding
    } catch (error) {
      if (this.forwardedPorts.get(remotePort)?.forwarding === forwarding) {
        this.forwardedPorts.delete(remotePort)
      }
      throw error
    }
  }

  async stopForwardPort(
    workspacePath: string,
    remotePort: number,
  ): Promise<void> {
    const entry = this.forwardedPorts.get(remotePort)
    if (!entry || !entry.owners.has(workspacePath)) {
      return
    }
    if (entry.stopping) {
      await entry.stopping
      return
    }
    if (entry.owners.size > 1) {
      entry.owners.delete(workspacePath)
      return
    }
    const stopping = (async (): Promise<void> => {
      const port = await entry.forwarding
      await runForwardControl(
        this.controlPath,
        this.location.target,
        'cancel',
        port.localPort,
        port.remotePort,
      )
      if (this.forwardedPorts.get(remotePort) !== entry) {
        return
      }

      entry.owners.delete(workspacePath)
      this.forwardedPorts.delete(remotePort)
    })()
    entry.stopping = stopping
    try {
      await stopping
    } finally {
      if (entry.stopping === stopping) {
        entry.stopping = undefined
      }
    }
  }

  async getForwardedPorts(
    workspacePath: string,
  ): Promise<readonly ForwardedPort[]> {
    const entries = this.forwardedPorts
      .values()
      .filter((entry) => entry.owners.has(workspacePath))
      .toArray()
    const results = await Promise.allSettled(
      entries.map((entry) => entry.forwarding),
    )
    return results.flatMap((result) =>
      result.status === 'fulfilled' ? [result.value] : [],
    )
  }
}

const spawnConnection = async (
  location: RemoteLocation,
  onClose: OnClose,
  signal: AbortSignal,
  allowCompatible = false,
): Promise<RemoteConnection> => {
  if (signal.aborted) {
    throw new Error('Remote SSH workspace setup was cancelled')
  }
  const controlPath = getControlPath(location)
  await rm(controlPath, { force: true })
  const localPort = await getAvailablePort()
  const child = SshProcessRegistry.register(
    spawn(sshExecutable, getSshArgs(location, controlPath, allowCompatible), {
      stdio: ['pipe', 'pipe', 'pipe'],
    }),
  )
  const connection = new RemoteConnection(
    child,
    location,
    controlPath,
    localPort,
    onClose,
    (message) => setConnectionProgress(location, message),
    signal,
    allowCompatible,
  )
  await connection.waitUntilReady()
  return connection
}

const createConnection = async (
  location: RemoteLocation,
  onClose: OnClose,
  signal: AbortSignal,
): Promise<Connection> => {
  setConnectionProgress(
    location,
    'Establishing connection to the Remote SSH host…',
  )
  try {
    const owner: { session?: ConnectionSession } = {}
    const initial = await spawnConnection(
      location,
      (error) => {
        if (owner.session) owner.session.connectionClosed(initial)
        else onClose(error)
      },
      signal,
      state.updateMode === 'background',
    )
    if (initial.version === manifest.serverVersion) return initial
    const router = await BackendRouter.create(
      await initial.getWorkspaceBackend(),
      signal,
    )
    const session = new ConnectionSession(initial, router, signal, onClose)
    owner.session = session
    const selectedSession = session
    void (async (): Promise<void> => {
      const controller = new AbortController()
      const updateSignal = AbortSignal.any([signal, controller.signal])
      try {
        await installServer(location, manifest, updateSignal)
        updateSignal.throwIfAborted()
        const updated = await spawnConnection(
          location,
          () => selectedSession.connectionClosed(updated),
          updateSignal,
        )
        // Readiness includes SSH forwarding; also probe the real backend before
        // publishing it. A failed probe must leave the original route untouched.
        await updated.invokeBackend('file-system-process', 'FileSystem.stat', [
          'file:///',
        ])
        await selectedSession.switchTo(updated)
        setConnectionProgress(
          location,
          'Remote SSH server updated in the background.',
        )
      } catch (error) {
        controller.abort()
        if (!signal.aborted)
          setConnectionProgress(
            location,
            `Remote SSH background update failed; continuing with the previous server: ${error instanceof Error ? error.message : String(error)}`,
          )
      }
    })()
    return session
  } catch (error) {
    if (signal.aborted) {
      connectionProgress.delete(location.identity)
      throw new Error('Remote SSH workspace setup was cancelled')
    }
    if (!(error instanceof InstallRequiredError)) {
      connectionProgress.delete(location.identity)
      throw error
    }
    setConnectionProgress(location, getInstallProgressMessage(manifest))
    try {
      await installServer(location, manifest, signal)
    } catch (error) {
      connectionProgress.delete(location.identity)
      if (signal.aborted) {
        throw new Error('Remote SSH workspace setup was cancelled')
      }
      throw ConnectionError.create(
        location.target,
        'install',
        error,
        remoteLogPath,
      )
    }
    setConnectionProgress(
      location,
      'Starting the LVCE Editor server on the Remote SSH host…',
    )
    try {
      return await spawnConnection(location, onClose, signal)
    } catch (error) {
      connectionProgress.delete(location.identity)
      throw error
    }
  }
}

const getErrorMessage = (error: unknown): string => {
  return error instanceof Error ? error.message : String(error)
}

const reconnectConnection = (
  location: RemoteLocation,
  onClose: OnClose,
  signal: AbortSignal,
): Promise<Connection> => {
  return Reconnect.reconnect({
    connect: () => createConnection(location, onClose, signal),
    onAttempt: (attempt, maxAttempts) => {
      ConnectionState.set(location.identity, {
        attempt,
        error: ConnectionState.get(location.identity).error,
        maxAttempts,
        status: 'reconnecting',
      })
    },
    onRetry: (error) => {
      const state = ConnectionState.get(location.identity)
      ConnectionState.set(location.identity, {
        ...state,
        error: getErrorMessage(error),
      })
    },
    signal,
  })
}

const startConnectionSetup = (
  location: RemoteLocation,
  operationIds: Set<number>,
  reconnecting: boolean,
): ConnectionSetup => {
  const { identity } = location
  const controller = new AbortController()
  const setup: ConnectionSetup = {
    controller,
    established: false,
    operationIds,
    promise: undefined as never,
    settled: false,
  }
  const onClose: OnClose = (error) => {
    controller.abort()
    if (connections.get(identity) !== setup) {
      // Disposed or already replaced; nothing to reconnect.
      return
    }
    connectionProgress.delete(identity)
    connections.delete(identity)
    if (setup.established) {
      // The established connection dropped unexpectedly (network loss,
      // sleep, server restart). Keep the workspace alive and reconnect;
      // new requests wait for the replacement connection.
      ConnectionState.set(identity, {
        attempt: 0,
        error: error ? getErrorMessage(error) : '',
        maxAttempts: Reconnect.reconnectDelays.length,
        status: 'reconnecting',
      })
      startConnectionSetup(location, new Set(), true)
    } else if (reconnecting) {
      ConnectionState.set(identity, {
        error: error
          ? getErrorMessage(error)
          : 'Remote SSH connection closed while reconnecting',
        status: 'disconnected',
      })
    }
  }
  const connection = reconnecting
    ? reconnectConnection(location, onClose, controller.signal)
    : createConnection(location, onClose, controller.signal)
  const markEstablished = async (): Promise<Connection> => {
    const value = await connection
    if (connections.get(identity) === setup) {
      setup.established = true
    }
    return value
  }
  setup.promise = markEstablished()
  // Handle both outcomes in the same promise turn so cleanup stays ordered with connection users.
  // eslint-disable-next-line unicorn/prefer-then-catch
  void setup.promise.then(
    () => {
      setup.settled = true
      if (
        connections.get(identity) === setup &&
        ConnectionState.get(identity).status !== 'connected'
      ) {
        ConnectionState.set(identity, { status: 'connected' })
      }
    },
    (error) => {
      setup.settled = true
      controller.abort()
      if (connections.get(identity) !== setup) {
        return
      }
      connections.delete(identity)
      if (reconnecting) {
        ConnectionState.set(identity, {
          error: getErrorMessage(error),
          status: 'disconnected',
        })
      }
    },
  )
  connections.set(identity, setup)
  return setup
}

const getConnection = async (
  location: RemoteLocation,
  operationId?: number,
): Promise<Connection> => {
  let setup = connections.get(location.identity)
  if (!setup) {
    setup = startConnectionSetup(
      location,
      new Set(typeof operationId === 'number' ? [operationId] : []),
      false,
    )
  } else if (typeof operationId === 'number') {
    // A workspace-open request can first reach the remote filesystem through
    // an unscoped stat before the Remote SSH extension joins with its progress
    // operation ID. Associate that ID with the shared setup so closing the
    // progress dialog can still abort the in-flight SSH work.
    setup.operationIds.add(operationId)
  }
  return setup.promise
}

export const getConnectionState = (
  location: RemoteLocation,
): ConnectionState.ConnectionState => {
  return ConnectionState.get(location.identity)
}

export const waitForConnectionState = (
  location: RemoteLocation,
  version: number,
): Promise<ConnectionState.ConnectionState> => {
  return ConnectionState.waitForChange(location.identity, version)
}

export const cancelConnectionSetup = (
  location: RemoteLocation,
  operationId: number,
): void => {
  const setup = connections.get(location.identity)
  if (
    !setup ||
    setup.settled ||
    !setup.operationIds.delete(operationId) ||
    setup.operationIds.size > 0
  ) {
    return
  }
  setup.controller.abort()
}

export const invokeWorkspaceBackend: InvokeBackend = async (
  location,
  type,
  method,
  ...params
) => {
  const connection = await getConnection(location)
  return connection.invokeBackend(type, method, params)
}

export const invokeWorkspaceBackendForOperation = async (
  location: RemoteLocation,
  type: string,
  method: string,
  operationId: number,
  ...params: readonly unknown[]
): Promise<unknown> => {
  const connection = await getConnection(location, operationId)
  return connection.invokeBackend(type, method, params)
}

export const connectWorkspaceBackend = async (
  location: RemoteLocation,
  operationId?: number,
): Promise<WorkspaceBackend> => {
  const connection = await getConnection(location, operationId)
  return connection.getWorkspaceBackend()
}

export const disposeWorkspace = async (
  location: RemoteLocation,
): Promise<void> => {
  ConnectionState.dispose(location.identity)
  const setup = connections.get(location.identity)
  if (!setup) {
    return
  }
  connections.delete(location.identity)
  connectionProgress.delete(location.identity)
  setup.controller.abort()
  try {
    const connection = await setup.promise
    await connection.dispose?.()
  } catch {
    // An in-progress connection rejects when its abort signal is handled.
  }
}

export const forwardPort = async (
  location: RemoteLocation,
  remotePort: number,
): Promise<ForwardedPort> => {
  validatePort(remotePort)
  const connection = await getConnection(location)
  return connection.forwardPort(location.path, remotePort)
}

export const stopForwardPort = async (
  location: RemoteLocation,
  remotePort: number,
): Promise<void> => {
  validatePort(remotePort)
  const connection = connections.get(location.identity)
  if (!connection) {
    return
  }
  const activeConnection = await connection.promise
  await activeConnection.stopForwardPort(location.path, remotePort)
}

export const getForwardedPorts = async (
  location: RemoteLocation,
): Promise<readonly ForwardedPort[]> => {
  const connection = connections.get(location.identity)
  if (!connection) {
    return []
  }
  const activeConnection = await connection.promise
  return activeConnection.getForwardedPorts(location.path)
}

export const waitForOpenRequest = async (
  location: RemoteLocation,
): Promise<OpenRequest> => {
  const connection = await getConnection(location)
  return connection.waitForOpenRequest()
}

export const dispose = (): void => {
  for (const setup of connections.values()) setup.controller.abort()
  connections.clear()
  connectionProgress.clear()
  ConnectionState.clear()
}

export const _getSshArgs = getSshArgs
export const _getRemoteCommand = getRemoteCommand
export const _getInstallProgressMessage = getInstallProgressMessage
export const _validatePort = validatePort
export const _resetConnections = (): void => {
  dispose()
}
