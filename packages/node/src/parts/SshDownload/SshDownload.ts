import { mkdir, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import * as RemoteSshUri from '../RemoteSshUri/RemoteSshUri.ts'
import {
  invokeWorkspaceBackend,
  type InvokeBackend,
} from '../SshTransport/SshTransport.ts'

// Dirent types reported by the remote file-system-process.
const Directory = 3
const File = 7
const Symlink = 9

const maxNameAttempts = 10_000

export interface DownloadOptions {
  readonly downloadDir?: string
  readonly invokeBackend?: InvokeBackend
}

// Matches the editor's own Downloads folder (shared-process PlatformPaths).
export const getDownloadDir = (
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string => {
  return env.XDG_DOWNLOAD_DIR || path.join(home, 'Downloads')
}

const toFileUri = (filePath: string): string => {
  const url = new URL('file:///')
  url.pathname = filePath
  return url.href
}

const isSafeName = (name: unknown): name is string => {
  return (
    typeof name === 'string' &&
    name !== '' &&
    name !== '.' &&
    name !== '..' &&
    !/[/\\\0]/.test(name)
  )
}

const getCandidateName = (
  name: string,
  index: number,
  isDirectory: boolean,
): string => {
  if (index === 0) {
    return name
  }
  const extension = isDirectory ? '' : path.extname(name)
  const base = extension ? name.slice(0, -extension.length) : name
  return `${base} (${index})${extension}`
}

// Never overwrite local files: like a browser download, an existing name
// receives a numbered suffix.
const createUnique = async (
  parent: string,
  name: string,
  isDirectory: boolean,
  create: (candidate: string) => Promise<void>,
): Promise<string> => {
  for (let index = 0; index < maxNameAttempts; index++) {
    const candidate = path.join(
      parent,
      getCandidateName(name, index, isDirectory),
    )
    try {
      await create(candidate)
      return candidate
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error
      }
    }
  }
  throw new Error(`No available download name for ${name} in ${parent}`)
}

export const download = async (
  uri: string,
  {
    downloadDir = getDownloadDir(),
    invokeBackend = invokeWorkspaceBackend,
  }: DownloadOptions = {},
): Promise<string> => {
  const location = RemoteSshUri.parse(uri)
  const invokeFileSystem = (
    method: string,
    remotePath: string,
    ...params: readonly unknown[]
  ): Promise<unknown> => {
    return invokeBackend(
      location,
      'file-system-process',
      method,
      toFileUri(remotePath),
      ...params,
    )
  }
  const readContent = async (remotePath: string): Promise<Buffer> => {
    const value = await invokeFileSystem(
      'FileSystem.readFile',
      remotePath,
      'base64',
    )
    if (typeof value !== 'string') {
      throw new TypeError('Remote SSH read returned invalid content')
    }
    return Buffer.from(value, 'base64')
  }
  const resolveSymlinkType = async (remotePath: string): Promise<unknown> => {
    try {
      return await invokeFileSystem('FileSystem.stat', remotePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        // Broken links have no content to download.
        return undefined
      }
      throw error
    }
  }
  const downloadDirectoryContents = async (
    remotePath: string,
    localPath: string,
  ): Promise<void> => {
    const dirents = await invokeFileSystem(
      'FileSystem.readDirWithFileTypes',
      remotePath,
    )
    if (!Array.isArray(dirents)) {
      throw new TypeError('Remote SSH directory read returned invalid entries')
    }
    for (const dirent of dirents) {
      const name: unknown = dirent?.name
      if (!isSafeName(name)) {
        throw new Error(`Invalid remote file name: ${String(name)}`)
      }
      const childRemotePath = path.posix.join(remotePath, name)
      const childLocalPath = path.join(localPath, name)
      let { type } = dirent
      if (type === Symlink) {
        // Linked files are copied by content. Linked folders are skipped
        // because they can point to an ancestor and never terminate.
        type = await resolveSymlinkType(childRemotePath)
        if (type !== File) {
          continue
        }
      }
      if (type === Directory) {
        await mkdir(childLocalPath)
        await downloadDirectoryContents(childRemotePath, childLocalPath)
      } else if (type === File) {
        await writeFile(childLocalPath, await readContent(childRemotePath), {
          flag: 'wx',
        })
      }
      // Sockets, FIFOs and devices have no downloadable content; reading a
      // FIFO could block forever.
    }
  }

  const type = await invokeFileSystem('FileSystem.stat', location.path)
  const name = path.posix.basename(location.path) || location.target
  if (!isSafeName(name)) {
    throw new Error(`Invalid remote file name: ${name}`)
  }
  await mkdir(downloadDir, { recursive: true })
  if (type === Directory) {
    const target = await createUnique(downloadDir, name, true, (candidate) =>
      mkdir(candidate),
    )
    try {
      await downloadDirectoryContents(location.path, target)
    } catch (error) {
      // Do not leave an incomplete copy that looks like a finished download.
      await rm(target, { force: true, recursive: true })
      throw error
    }
    return target
  }
  if (type !== File) {
    throw new Error(`Not a file or folder: ${location.path}`)
  }
  const content = await readContent(location.path)
  return createUnique(downloadDir, name, false, (candidate) =>
    writeFile(candidate, content, { flag: 'wx' }),
  )
}
