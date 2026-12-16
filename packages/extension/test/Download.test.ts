import type {
  StatusBarItem,
  StatusBarItemProvider,
  StatusBarItemProviderHandle,
} from '@lvce-editor/api'
import { expect, jest, test } from '@jest/globals'
import {
  commandId,
  download,
  getDownloadName,
  provideMenuEntries,
  type DownloadDependencies,
} from '../src/parts/Download/Download.ts'

interface FakeStatusBar {
  readonly events: string[]
  readonly getVisibleItems: () => readonly (StatusBarItem | undefined)[]
  readonly registerStatusBarItemProvider: DownloadDependencies['registerStatusBarItemProvider']
}

const createFakeStatusBar = (): FakeStatusBar => {
  const providers = new Map<string, StatusBarItemProvider>()
  const events: string[] = []
  return {
    events,
    getVisibleItems: () =>
      Array.from(providers.values(), (provider) => provider.getStatusBarItem()),
    registerStatusBarItemProvider: (provider): StatusBarItemProviderHandle => {
      providers.set(provider.id, provider)
      events.push(`register ${provider.id}`)
      return {
        async dispose(): Promise<void> {
          providers.delete(provider.id)
          events.push(`dispose ${provider.id}`)
        },
        async refresh(): Promise<void> {
          events.push(`refresh ${provider.id}`)
        },
      }
    },
  }
}

const createDependencies = (
  statusBar: FakeStatusBar,
  overrides: Partial<DownloadDependencies> = {},
): DownloadDependencies => ({
  download: async () => '/home/user/Downloads/file.txt',
  log: async (): Promise<void> => {},
  notify: async (): Promise<void> => {},
  registerStatusBarItemProvider: statusBar.registerStatusBarItemProvider,
  ...overrides,
})

test('offers a download entry only for remote SSH resources', () => {
  expect(
    provideMenuEntries({
      isDirectory: false,
      uri: 'remote-ssh://example.com/home/user/file.txt',
    }),
  ).toEqual([{ command: commandId, id: 'download', label: 'Download' }])
  expect(
    provideMenuEntries({ isDirectory: true, uri: 'file:///home/user' }),
  ).toEqual([])
})

test('uses the decoded resource name and falls back to the host for the root', () => {
  expect(getDownloadName('remote-ssh://example.com/home/my%20videos/')).toBe(
    'my videos',
  )
  expect(getDownloadName('remote-ssh://user@example.com/')).toBe('example.com')
})

test('shows a spinning status bar item while downloading and removes it afterwards', async () => {
  const statusBar = createFakeStatusBar()
  const pending = Promise.withResolvers<string>()
  const log = jest.fn(async (_message: string) => {})
  const downloadPromise = download(
    'remote-ssh://example.com/home/user/videos',
    createDependencies(statusBar, {
      download: () => pending.promise,
      log,
    }),
  )
  await Promise.resolve()

  const [item] = statusBar.getVisibleItems()
  expect(item).toEqual({
    ariaLabel: 'Downloading: videos',
    icon: 'MaskIconSync',
    name: expect.stringMatching(/^remote-ssh\.download\.\d+$/),
    spinning: true,
    text: 'Downloading: videos',
    title: 'Downloading: videos',
  })

  pending.resolve('/home/user/Downloads/videos')
  await downloadPromise

  expect(statusBar.getVisibleItems()).toEqual([])
  expect(statusBar.events.map((event) => event.split(' ', 1)[0])).toEqual([
    'register',
    'refresh',
    'dispose',
  ])
  expect(log).toHaveBeenCalledWith(
    'Downloaded remote-ssh://example.com/home/user/videos to /home/user/Downloads/videos',
  )
})

test('keeps concurrent downloads in separate status bar items', async () => {
  const statusBar = createFakeStatusBar()
  const pending = new Map<string, () => void>()
  const dependencies = createDependencies(statusBar, {
    download: (uri) =>
      new Promise<string>((resolve) => {
        pending.set(uri, () => resolve(uri))
      }),
  })
  const first = download('remote-ssh://example.com/a.txt', dependencies)
  const second = download('remote-ssh://example.com/b', dependencies)
  await Promise.resolve()

  expect(statusBar.getVisibleItems().map((item) => item?.text)).toEqual([
    'Downloading: a.txt',
    'Downloading: b',
  ])

  pending.get('remote-ssh://example.com/a.txt')?.()
  await first
  expect(statusBar.getVisibleItems().map((item) => item?.text)).toEqual([
    'Downloading: b',
  ])

  pending.get('remote-ssh://example.com/b')?.()
  await second
  expect(statusBar.getVisibleItems()).toEqual([])
})

test('removes the status bar item and reports a failed download', async () => {
  const statusBar = createFakeStatusBar()
  const log = jest.fn(async (_message: string) => {})
  const notify = jest.fn(async (_type: string, _message: string) => {})

  await download(
    'remote-ssh://example.com/home/user/file.txt',
    createDependencies(statusBar, {
      download: async () => {
        throw new Error('permission denied')
      },
      log,
      notify,
    }),
  )

  expect(statusBar.getVisibleItems()).toEqual([])
  expect(notify).toHaveBeenCalledWith(
    'error',
    'Failed to download file.txt: permission denied',
  )
  expect(log).toHaveBeenCalledWith(
    'ERROR: Failed to download remote-ssh://example.com/home/user/file.txt: permission denied',
  )
})
