import {
  registerExplorerContextMenuProvider,
  registerStatusBarItemProvider,
  showNotification,
  type ExplorerContext,
  type ExplorerContextMenuEntry,
  type NotificationType,
  type StatusBarItemProvider,
  type StatusBarItemProviderHandle,
} from '@lvce-editor/api'
import * as OutputChannel from '../OutputChannel/OutputChannel.ts'
import * as Rpc from '../Rpc/Rpc.ts'

export const commandId = 'remote-ssh.download'

export interface DownloadDependencies {
  readonly download: (uri: string) => Promise<unknown>
  readonly log: (message: string) => Promise<void>
  readonly notify: (type: NotificationType, message: string) => Promise<void>
  readonly registerStatusBarItemProvider: (
    provider: StatusBarItemProvider,
  ) => StatusBarItemProviderHandle
}

const defaultDependencies: DownloadDependencies = {
  download: (uri) => Rpc.invoke('SshFileSystem.download', uri),
  log: OutputChannel.log,
  notify: async (type, message) => {
    await showNotification(type, message)
  },
  registerStatusBarItemProvider,
}

const state = { nextId: 1 }

export const getDownloadName = (uri: string): string => {
  const url = new URL(uri)
  const segments = url.pathname.split('/').filter(Boolean)
  const last = segments.at(-1)
  return last ? decodeURIComponent(last) : url.hostname
}

export const provideMenuEntries = (
  context: ExplorerContext,
): readonly ExplorerContextMenuEntry[] => {
  if (!context.uri.startsWith('remote-ssh://')) {
    return []
  }
  return [{ command: commandId, id: 'download', label: 'Download' }]
}

export const registerMenu = (): { readonly dispose: () => void } => {
  return registerExplorerContextMenuProvider({
    id: commandId,
    provideMenuEntries,
  })
}

const getErrorMessage = (error: unknown): string => {
  return error instanceof Error ? error.message : String(error)
}

export const download = async (
  uri: string,
  dependencies: DownloadDependencies = defaultDependencies,
): Promise<void> => {
  const name = getDownloadName(uri)
  // Each download owns its status bar item, so concurrent downloads are shown
  // and removed independently.
  const id = `${commandId}.${state.nextId++}`
  const text = `Downloading: ${name}`
  const statusBarItem = dependencies.registerStatusBarItemProvider({
    getStatusBarItem: () => ({
      ariaLabel: text,
      icon: 'MaskIconSync',
      name: id,
      spinning: true,
      text,
      title: text,
    }),
    id,
  })
  try {
    await statusBarItem.refresh()
    const localPath = await dependencies.download(uri)
    await dependencies.log(`Downloaded ${uri} to ${String(localPath)}`)
  } catch (error) {
    const message = getErrorMessage(error)
    await dependencies.log(`ERROR: Failed to download ${uri}: ${message}`)
    await dependencies.notify('error', `Failed to download ${name}: ${message}`)
  } finally {
    await statusBarItem.dispose()
  }
}
