import {
  activate as activateExtensionApi,
  getWorkspaceUri,
  registerCommand,
  registerFileSystemProvider,
  registerPortProvider,
} from '@lvce-editor/api'
import * as Cloudflare from '../../../../shared/src/parts/Cloudflare/Cloudflare.ts'
import * as Connect from '../Connect/Connect.ts'
import * as ConnectionMonitor from '../ConnectionMonitor/ConnectionMonitor.ts'
import * as Download from '../Download/Download.ts'
import { fileSystem } from '../FileSystem/FileSystem.ts'
import * as ProcessConnection from '../ProcessConnection/ProcessConnection.ts'
import * as RemoteCli from '../RemoteCli/RemoteCli.ts'
import * as Rpc from '../Rpc/Rpc.ts'
import * as WorkspaceConnection from '../WorkspaceConnection/WorkspaceConnection.ts'

const state = {
  activated: false,
  downloadMenuRegistration: undefined as { dispose: () => void } | undefined,
  portProviderRegistration: undefined as { dispose: () => void } | undefined,
}

const prepareWorkspace = async (workspaceUri: string): Promise<unknown> => {
  const prepared = await Connect.prepare(workspaceUri)
  if (!prepared) {
    return false
  }
  return { disposeCommand: 'remote-ssh.disposeWorkspace' }
}

const disposeWorkspace = async (
  workspaceUri: string,
  nextWorkspaceUri: string,
): Promise<void> => {
  ProcessConnection.disposeWorkspace(workspaceUri)
  RemoteCli.stopWorkspace(workspaceUri)
  ConnectionMonitor.stopWorkspace(workspaceUri)
  await Rpc.invoke(
    'SshWorkspace.disposeWorkspace',
    workspaceUri,
    nextWorkspaceUri,
  )
}

export const activate = async (): Promise<void> => {
  if (state.activated) {
    return
  }
  state.activated = true
  try {
    await activateExtensionApi()
    Connect.registerWorkspaceProgress()
    registerFileSystemProvider(fileSystem)
    state.portProviderRegistration = registerPortProvider({
      async providePorts(workspaceUri) {
        const ports = (await Rpc.invoke(
          'SshWorkspace.getForwardedPorts',
          workspaceUri,
        )) as readonly {
          readonly localPort: number
          readonly remotePort: number
        }[]
        return ports.map(({ localPort, remotePort }) => ({
          active: true,
          forwardedAddress: `localhost:${localPort}`,
          origin: 'Remote SSH',
          port: remotePort,
          runningProcess: '',
        }))
      },
      scheme: 'remote-ssh',
    })
    state.downloadMenuRegistration = Download.registerMenu()
    registerCommand({
      execute: (uri: string) => Download.download(uri),
      id: Download.commandId,
    })
    registerCommand({
      execute: Cloudflare.openConnections,
      id: 'remote-ssh.cloudflare',
    })
    registerCommand({
      execute: () => Connect.connect(),
      id: 'remote-ssh.connect',
    })
    registerCommand({
      execute: (workspaceUri: string, port: number) =>
        Rpc.invoke('SshWorkspace.forwardPort', workspaceUri, port),
      id: 'remote-ssh.forwardPort',
    })
    registerCommand({
      execute: (workspaceUri: string, port: number) =>
        Rpc.invoke('SshWorkspace.stopForwardPort', workspaceUri, port),
      id: 'remote-ssh.stopForwardPort',
    })
    registerCommand({
      execute: prepareWorkspace,
      id: 'remote-ssh.prepareWorkspace',
    })
    registerCommand({
      execute: disposeWorkspace,
      id: 'remote-ssh.disposeWorkspace',
    })
    registerCommand({
      execute: ProcessConnection.connect,
      id: 'remote-ssh.connectToProcess',
    })
    registerCommand({
      execute: (uri: string, type: string, ...args: readonly unknown[]) =>
        Rpc.invoke('SshWorkspace.request', uri, type, ...args),
      id: 'remote-ssh.request',
    })
    const workspaceUri = await getWorkspaceUri()
    if (
      typeof workspaceUri === 'string' &&
      workspaceUri.startsWith('remote-ssh://')
    ) {
      await Connect.restore(workspaceUri)
    }
  } catch (error) {
    state.activated = false
    await Connect.disposeWorkspaceProgress()
    state.portProviderRegistration?.dispose()
    state.portProviderRegistration = undefined
    state.downloadMenuRegistration?.dispose()
    state.downloadMenuRegistration = undefined
    ConnectionMonitor.stop()
    WorkspaceConnection.reset()
    throw error
  }
}

export const deactivate = async (): Promise<void> => {
  state.activated = false
  await Connect.disposeWorkspaceProgress()
  state.portProviderRegistration?.dispose()
  state.portProviderRegistration = undefined
  state.downloadMenuRegistration?.dispose()
  state.downloadMenuRegistration = undefined
  ProcessConnection.dispose()
  RemoteCli.stop()
  ConnectionMonitor.stop()
  WorkspaceConnection.reset()
  await Rpc.dispose()
}
