import { deepStrictEqual, rejects, strictEqual } from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import type { InvokeBackend } from '../src/parts/SshTransport/SshTransport.ts'
import {
  download,
  getDownloadDir,
} from '../src/parts/SshDownload/SshDownload.ts'

const Directory = 3
const File = 7
const Symlink = 9
const Fifo = 6

type RemoteEntry =
  | { readonly content: string; readonly type: typeof File }
  | { readonly type: typeof Fifo }
  | { readonly target: string; readonly type: typeof Symlink }
  | { readonly type: typeof Directory }

const createRemote = (
  entries: Record<string, RemoteEntry>,
): { readonly calls: string[]; readonly invokeBackend: InvokeBackend } => {
  const calls: string[] = []
  const resolve = (remotePath: string): RemoteEntry | undefined => {
    const entry = entries[remotePath]
    return entry?.type === Symlink ? resolve(entry.target) : entry
  }
  const invokeBackend: InvokeBackend = async (
    location,
    type,
    method,
    ...params
  ) => {
    strictEqual(location.target, 'example.com')
    strictEqual(type, 'file-system-process')
    const remotePath = decodeURIComponent(new URL(String(params[0])).pathname)
    calls.push(`${method} ${remotePath}`)
    const entry = resolve(remotePath)
    if (!entry) {
      throw Object.assign(new Error(`ENOENT: ${remotePath}`), {
        code: 'ENOENT',
      })
    }
    switch (method) {
      case 'FileSystem.readDirWithFileTypes': {
        const prefix = remotePath === '/' ? '/' : `${remotePath}/`
        return Object.entries(entries)
          .filter(
            ([candidate]) =>
              candidate.startsWith(prefix) &&
              candidate !== remotePath &&
              !candidate.slice(prefix.length).includes('/'),
          )
          .map(([candidate, child]) => ({
            name: candidate.slice(prefix.length),
            type: child.type,
          }))
      }
      case 'FileSystem.readFile':
        strictEqual(params[1], 'base64')
        if (entry.type !== File) throw new Error('not a file')
        return Buffer.from(entry.content).toString('base64')
      case 'FileSystem.stat':
        return entry.type
      default:
        throw new Error(`unexpected ${method}`)
    }
  }
  return { calls, invokeBackend }
}

const withDownloadDir = async (
  fn: (downloadDir: string) => Promise<void>,
): Promise<void> => {
  const root = await mkdtemp(path.join(tmpdir(), 'remote-ssh-download-'))
  try {
    await fn(path.join(root, 'Downloads'))
  } finally {
    await rm(root, { force: true, recursive: true })
  }
}

void test('uses the XDG download folder or ~/Downloads', () => {
  strictEqual(
    getDownloadDir({ XDG_DOWNLOAD_DIR: '/data/downloads' }, '/home/user'),
    '/data/downloads',
  )
  strictEqual(
    getDownloadDir({}, '/home/user'),
    path.join('/home/user', 'Downloads'),
  )
})

void test('downloads a remote file', async () => {
  await withDownloadDir(async (downloadDir) => {
    const { invokeBackend } = createRemote({
      '/home/user/report.txt': { content: 'remote report', type: File },
    })

    const result = await download(
      'remote-ssh://example.com/home/user/report.txt',
      { downloadDir, invokeBackend },
    )

    strictEqual(result, path.join(downloadDir, 'report.txt'))
    strictEqual(await readFile(result, 'utf8'), 'remote report')
  })
})

void test('never overwrites an existing local download', async () => {
  await withDownloadDir(async (downloadDir) => {
    const { invokeBackend } = createRemote({
      '/home/user/report.txt': { content: 'new', type: File },
      '/home/user/videos': { type: Directory },
    })
    const options = { downloadDir, invokeBackend }
    await download('remote-ssh://example.com/home/user/report.txt', options)
    const second = await download(
      'remote-ssh://example.com/home/user/report.txt',
      options,
    )
    await download('remote-ssh://example.com/home/user/videos', options)
    const secondFolder = await download(
      'remote-ssh://example.com/home/user/videos',
      options,
    )

    strictEqual(second, path.join(downloadDir, 'report (1).txt'))
    strictEqual(secondFolder, path.join(downloadDir, 'videos (1)'))
    deepStrictEqual(
      new Set(await readdir(downloadDir)),
      new Set(['report (1).txt', 'report.txt', 'videos', 'videos (1)']),
    )
  })
})

void test('downloads a folder recursively, following file links only', async () => {
  await withDownloadDir(async (downloadDir) => {
    const { calls, invokeBackend } = createRemote({
      '/srv/app': { type: Directory },
      '/srv/app/a.txt': { content: 'a', type: File },
      '/srv/app/broken-link': { target: '/missing', type: Symlink },
      '/srv/app/fifo': { type: Fifo },
      '/srv/app/link-to-a': { target: '/srv/app/a.txt', type: Symlink },
      '/srv/app/link-to-parent': { target: '/srv', type: Symlink },
      '/srv/app/nested': { type: Directory },
      '/srv/app/nested/b.txt': { content: 'b', type: File },
    })

    const result = await download('remote-ssh://example.com/srv/app', {
      downloadDir,
      invokeBackend,
    })

    strictEqual(result, path.join(downloadDir, 'app'))
    deepStrictEqual(
      new Set(await readdir(result)),
      new Set(['a.txt', 'link-to-a', 'nested']),
    )
    strictEqual(await readFile(path.join(result, 'link-to-a'), 'utf8'), 'a')
    strictEqual(
      await readFile(path.join(result, 'nested', 'b.txt'), 'utf8'),
      'b',
    )
    strictEqual(
      calls.some((call) => call.endsWith('/fifo') && !call.includes('stat')),
      false,
    )
    strictEqual(calls.includes('FileSystem.readDirWithFileTypes /srv'), false)
  })
})

void test('removes a partial folder download when it fails', async () => {
  await withDownloadDir(async (downloadDir) => {
    const remote = createRemote({
      '/srv/app': { type: Directory },
      '/srv/app/a.txt': { content: 'a', type: File },
      '/srv/app/b.txt': { content: 'b', type: File },
    })
    const invokeBackend: InvokeBackend = async (
      location,
      type,
      method,
      uri,
    ) => {
      if (method === 'FileSystem.readFile' && String(uri).endsWith('b.txt')) {
        throw new Error('connection lost')
      }
      return remote.invokeBackend(location, type, method, uri, 'base64')
    }

    await rejects(
      download('remote-ssh://example.com/srv/app', {
        downloadDir,
        invokeBackend,
      }),
      /connection lost/,
    )
    deepStrictEqual(await readdir(downloadDir), [])
  })
})

const escapingBackend: InvokeBackend = async (_location, _type, method) => {
  if (method === 'FileSystem.stat') return Directory
  if (method === 'FileSystem.readDirWithFileTypes') {
    return [{ name: '../escape.txt', type: File }]
  }
  return Buffer.from('bad').toString('base64')
}

void test('rejects remote names that would escape the download folder', async () => {
  await withDownloadDir(async (downloadDir) => {
    await writeFile(path.join(path.dirname(downloadDir), 'keep.txt'), 'keep')
    await rejects(
      download('remote-ssh://example.com/srv/app', {
        downloadDir,
        invokeBackend: escapingBackend,
      }),
      /Invalid remote file name: \.\.\/escape\.txt/,
    )
    const parentEntries = await readdir(path.dirname(downloadDir))
    deepStrictEqual(new Set(parentEntries), new Set(['Downloads', 'keep.txt']))
    deepStrictEqual(await readdir(downloadDir), [])
  })
})
