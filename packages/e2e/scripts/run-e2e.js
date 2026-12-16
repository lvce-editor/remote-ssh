import { fork, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer as createHttpServer, get as getHttp } from 'node:http'
import {
  access,
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chromium, expect } from '@playwright/test'
import { createSshServer } from 'e2e-helpers'
import { parse as parseRemoteSshUri } from '../../node/src/parts/RemoteSshUri/RemoteSshUri.ts'
import { toRemoteSshUri } from '../../extension/src/parts/SshTarget/SshTarget.ts'
import { runConnectionErrorScenarios } from './connection-error-scenarios.js'

const currentDir = dirname(fileURLToPath(import.meta.url))
const e2eRoot = join(currentDir, '..')
const repositoryRoot = join(e2eRoot, '..', '..')
const extensionPath = join(e2eRoot, '..', 'extension')
const testRunnerEntryPath = fileURLToPath(
  import.meta.resolve('@lvce-editor/test-with-playwright'),
)
const testRunnerPath = join(
  dirname(testRunnerEntryPath),
  '..',
  'bin',
  'test-with-playwright.js',
)

const sleep = async (milliseconds) => {
  const { promise, resolve } = Promise.withResolvers()
  setTimeout(resolve, milliseconds)
  await promise
}

const getSha256 = async (filePath) => {
  return createHash('sha256')
    .update(await readFile(filePath))
    .digest('hex')
}

const runProcessChecked = async (command, args) => {
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  const stdout = []
  const stderr = []
  child.stdout.on('data', (chunk) => stdout.push(String(chunk)))
  child.stderr.on('data', (chunk) => stderr.push(String(chunk)))
  const { promise, reject, resolve } = Promise.withResolvers()
  child.once('error', reject)
  child.once('close', (code) => {
    if (code !== 0) {
      reject(new Error(stderr.join('') || stdout.join('')))
      return
    }
    resolve()
  })
  return promise
}

const createRemoteServerArtifacts = async (
  runtimeRoot,
  { serverArchiveDelayMs = 0 } = {},
) => {
  const artifactsRoot = join(runtimeRoot, 'artifacts')
  const nodeRoot = join(artifactsRoot, 'node-test', 'bin')
  const nodeArchiveName = `node-test-linux-${process.arch}.tar.gz`
  const providedNodeArchivePath = process.env.LVCE_REMOTE_SSH_TEST_NODE_ARCHIVE
  const nodeArchivePath =
    providedNodeArchivePath || join(artifactsRoot, nodeArchiveName)
  const serverArchiveName = `lvce-remote-ssh-server-dev${process.arch === 'arm64' ? '-linux-arm64' : ''}.tar.gz`
  const serverArchivePath = join(repositoryRoot, serverArchiveName)
  const remoteRoot = join(runtimeRoot, 'remote-server')
  const backendScript =
    process.env.LVCE_REMOTE_SSH_BACKEND_SCRIPT ||
    join(
      repositoryRoot,
      'node_modules',
      '@lvce-editor',
      'server',
      'src',
      'server.js',
    )
  if (!providedNodeArchivePath) {
    await mkdir(nodeRoot, { recursive: true })
    await cp(process.execPath, join(nodeRoot, 'node'))
    await chmod(join(nodeRoot, 'node'), 0o755)
    // Include npm from the test runtime for the exact-version backend install.
    await cp(
      join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm'),
      join(artifactsRoot, 'node-test', 'lib', 'node_modules', 'npm'),
      { recursive: true },
    )
    await runProcessChecked('tar', [
      '-czf',
      nodeArchivePath,
      '-C',
      artifactsRoot,
      'node-test',
    ])
  }
  const archivePaths = new Map([
    [`/${nodeArchiveName}`, nodeArchivePath],
    [`/${serverArchiveName}`, serverArchivePath],
  ])
  let requestCount = 0
  const artifactServer = createHttpServer(async (request, response) => {
    const archivePath = archivePaths.get(request.url || '')
    if (!archivePath) {
      response.statusCode = 404
      response.end()
      return
    }
    requestCount++
    if (request.url === `/${serverArchiveName}` && serverArchiveDelayMs > 0) {
      await sleep(serverArchiveDelayMs)
    }
    response.end(await readFile(archivePath))
  })
  const { promise, reject, resolve } = Promise.withResolvers()
  artifactServer.once('error', reject)
  artifactServer.listen(0, '127.0.0.1', resolve)
  await promise
  const address = artifactServer.address()
  if (!address || typeof address === 'string') {
    throw new Error('Failed to determine the archive server port')
  }
  const archiveBaseUrl = `http://127.0.0.1:${address.port}`
  return {
    artifactServer,
    env: {
      LVCE_REMOTE_SSH_NODE_ARM64_ARCHIVE_NAME: nodeArchiveName,
      LVCE_REMOTE_SSH_NODE_ARM64_ARCHIVE_SHA256:
        await getSha256(nodeArchivePath),
      LVCE_REMOTE_SSH_NODE_ARM64_ARCHIVE_URL: `${archiveBaseUrl}/${nodeArchiveName}`,
      LVCE_REMOTE_SSH_NODE_ARCHIVE_NAME: nodeArchiveName,
      LVCE_REMOTE_SSH_NODE_ARCHIVE_SHA256: await getSha256(nodeArchivePath),
      LVCE_REMOTE_SSH_NODE_ARCHIVE_URL: `${archiveBaseUrl}/${nodeArchiveName}`,
      LVCE_REMOTE_SSH_NODE_VERSION: 'test-node',
      LVCE_REMOTE_SSH_FORCE_LOCAL_TRANSFER: '1',
      LVCE_REMOTE_SSH_REMOTE_ROOT: remoteRoot,
      ...(process.env.LVCE_REMOTE_SSH_BACKEND_SCRIPT
        ? { LVCE_REMOTE_SSH_BACKEND_SCRIPT: backendScript }
        : {}),
      LVCE_REMOTE_SSH_ARM64_SERVER_ARCHIVE_NAME: serverArchiveName,
      LVCE_REMOTE_SSH_ARM64_SERVER_ARCHIVE_SHA256:
        await getSha256(serverArchivePath),
      LVCE_REMOTE_SSH_ARM64_SERVER_ARCHIVE_URL: `${archiveBaseUrl}/${serverArchiveName}`,
      LVCE_REMOTE_SSH_SERVER_ARCHIVE_NAME: serverArchiveName,
      LVCE_REMOTE_SSH_SERVER_ARCHIVE_SHA256: await getSha256(serverArchivePath),
      LVCE_REMOTE_SSH_SERVER_ARCHIVE_URL: `${archiveBaseUrl}/${serverArchiveName}`,
      LVCE_REMOTE_SSH_SERVER_VERSION: 'dev',
    },
    getRequestCount: () => requestCount,
    remoteRoot,
  }
}

const closeServer = (server) => {
  if (!server) {
    return Promise.resolve()
  }
  const { promise, reject, resolve } = Promise.withResolvers()
  server.close((error) => (error ? reject(error) : resolve()))
  return promise
}

const stopRemoteServer = async (remoteRoot) => {
  if (!remoteRoot) {
    return
  }
  try {
    const files = await readdir(join(remoteRoot, 'run'))
    for (const file of files.filter(
      (value) => value.startsWith('server-') && value.endsWith('.json'),
    )) {
      const state = JSON.parse(
        await readFile(join(remoteRoot, 'run', file), 'utf8'),
      )
      try {
        process.kill(state.pid, 'SIGTERM')
      } catch {
        /* Already exited. */
      }
    }
  } catch {
    // The remote server may not have started or may already have exited.
  }
}

const getAvailablePort = async () => {
  const server = createServer()
  const { promise, reject, resolve } = Promise.withResolvers()
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    if (!address || typeof address === 'string') {
      reject(new Error('Failed to determine an available LVCE server port'))
      return
    }
    server.close((error) => {
      if (error) {
        reject(error)
        return
      }
      resolve(address.port)
    })
  })
  return promise
}

const stopProcess = async (child) => {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return
  }
  try {
    process.kill(-child.pid, 'SIGTERM')
  } catch {
    child.kill('SIGTERM')
  }
  const { promise, resolve } = Promise.withResolvers()
  child.once('exit', resolve)
  await Promise.race([promise, sleep(5_000)])
  if (child.exitCode === null && child.signalCode === null) {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      child.kill('SIGKILL')
    }
  }
}

const runPromptTest = async () => {
  const child = spawn(
    process.execPath,
    [
      testRunnerPath,
      `--only-extension=${extensionPath}`,
      '--test-path=.',
      ...process.argv.slice(2),
    ],
    {
      cwd: e2eRoot,
      env: process.env,
      stdio: 'inherit',
    },
  )
  const { promise, reject, resolve } = Promise.withResolvers()
  child.once('error', reject)
  child.once('close', (exitCode, signal) => {
    if (signal) {
      reject(new Error(`E2E test runner exited with signal ${signal}`))
      return
    }
    resolve(exitCode || 0)
  })
  return promise
}

const getBuiltinExtensionsPath = async () => {
  if (process.env.LVCE_REMOTE_SSH_LOCAL_LVCE_DIST) {
    return join(process.env.LVCE_REMOTE_SSH_LOCAL_LVCE_DIST, 'extensions')
  }
  const sharedProcessEntryPath = fileURLToPath(
    import.meta.resolve('@lvce-editor/shared-process'),
  )
  const modulePath = join(
    dirname(sharedProcessEntryPath),
    'src',
    'parts',
    'BuiltinExtensionsPath',
    'BuiltinExtensionsPath.js',
  )
  const module = await import(pathToFileURL(modulePath).href)
  return module.getBuiltinExtensionsPath()
}

const prepareExtensions = async (runtimeRoot) => {
  const builtinExtensionsPath = await getBuiltinExtensionsPath()
  const gitExtensionPath = join(
    repositoryRoot,
    '.tmp',
    'remote-ssh-server',
    'lvce-server',
    'extensions',
    'builtin.git',
  )
  const extensions = [
    { id: 'builtin.remote-ssh', source: extensionPath },
    { id: 'builtin.git', source: gitExtensionPath },
  ]
  const installedExtensionPaths = extensions.map(({ id }) =>
    join(builtinExtensionsPath, id),
  )
  let staticConfigContent
  let staticConfigPath
  for (const installedExtensionPath of installedExtensionPaths) {
    try {
      await access(installedExtensionPath)
      throw new Error(
        `Refusing to replace existing built-in extension: ${installedExtensionPath}`,
      )
    } catch (error) {
      if (error && error.code !== 'ENOENT') {
        throw error
      }
    }
  }
  try {
    for (const [index, { source }] of extensions.entries()) {
      await cp(source, installedExtensionPaths[index], { recursive: true })
    }

    const frontendConfig = JSON.parse(
      await readFile(
        join(builtinExtensionsPath, '..', '..', '..', 'config.json'),
        'utf8',
      ),
    )
    const frontendVersion = frontendConfig.version.replace(/^v/, '')
    const installationVersion = `dev-editor-${frontendVersion}`
    const testExtensionPath = join(
      runtimeRoot,
      'static',
      'test',
      'extensions',
      'builtin.remote-ssh',
    )
    await writeFile(
      join(runtimeRoot, 'config.json'),
      JSON.stringify(frontendConfig),
    )
    await cp(extensionPath, testExtensionPath, { recursive: true })
    const manifestPath = join(testExtensionPath, 'extension.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    await writeFile(
      manifestPath,
      `${JSON.stringify({ ...manifest, builtin: true }, undefined, 2)}\n`,
    )

    if (!process.env.LVCE_REMOTE_SSH_LOCAL_LVCE_DIST) {
      staticConfigPath = join(
        builtinExtensionsPath,
        '..',
        '..',
        '..',
        'config.json',
      )
      staticConfigContent = await readFile(staticConfigPath, 'utf8')
      const staticConfig = JSON.parse(staticConfigContent)
      const headerIndex = staticConfig.headers.length
      staticConfig.headers.push({
        'Cache-Control': 'no-store',
        'Content-Security-Policy':
          "default-src 'none'; connect-src 'self' ws://127.0.0.1:* ws://localhost:*; script-src 'self';",
        'Content-Type': 'text/javascript',
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cross-Origin-Resource-Policy': 'same-origin',
      })
      const commitHash = basename(dirname(builtinExtensionsPath))
      for (const relativePath of ['builtin.remote-ssh/dist/remoteSshMain.js']) {
        staticConfig.files[`/${commitHash}/extensions/${relativePath}`] =
          headerIndex
      }
      const localHeaderIndex = staticConfig.headers.length
      staticConfig.headers.push({
        ...staticConfig.headers[headerIndex],
        'Content-Security-Policy':
          "default-src 'none'; connect-src 'self'; script-src 'self';",
      })
      for (const relativePath of [
        'builtin.git/dist/gitMain.js',
        'builtin.git/git-worker/dist/gitWorkerMain.js',
      ]) {
        staticConfig.files[`/${commitHash}/extensions/${relativePath}`] =
          localHeaderIndex
      }
      await writeFile(
        staticConfigPath,
        `${JSON.stringify(staticConfig, undefined, 2)}\n`,
      )
    }

    return {
      builtinExtensionsPath,
      frontendVersion,
      installationVersion,
      installedExtensionPaths,
      staticConfigContent,
      staticConfigPath,
      testExtensionPath,
    }
  } catch (error) {
    if (staticConfigContent && staticConfigPath) {
      await writeFile(staticConfigPath, staticConfigContent)
    }
    for (const installedExtensionPath of installedExtensionPaths) {
      await rm(installedExtensionPath, { force: true, recursive: true })
    }
    throw error
  }
}

const cleanup = async (tasks) => {
  const errors = []
  for (const task of tasks) {
    try {
      await task()
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, 'Failed to clean up remote SSH E2E test')
  }
}

const startLvceServer = async ({ env, onlyExtensionPath, port }) => {
  const serverPath = process.env.LVCE_REMOTE_SSH_LOCAL_LVCE_DIST
    ? process.env.LVCE_REMOTE_SSH_LOCAL_LVCE_SERVER_PATH ||
      process.env.LVCE_REMOTE_SSH_BACKEND_SCRIPT
    : join(
        repositoryRoot,
        'node_modules',
        '@lvce-editor',
        'server',
        'src',
        'server.js',
      )
  const child = fork(serverPath, {
    detached: true,
    env: {
      ...env,
      ELECTRON_RUN_AS_NODE: '',
      ...(process.env.LVCE_REMOTE_SSH_LOCAL_LVCE_DIST
        ? {
            LVCE_STATIC_ROOT:
              process.env.LVCE_REMOTE_SSH_LOCAL_STATIC_ROOT ||
              join(
                process.env.LVCE_REMOTE_SSH_LOCAL_LVCE_DIST,
                'playground',
                'static',
              ),
          }
        : {}),
      ...(onlyExtensionPath ? { ONLY_EXTENSION: onlyExtensionPath } : {}),
      PORT: String(port),
      TEST_PATH: e2eRoot,
    },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  })
  const { promise, reject, resolve } = Promise.withResolvers()
  const timer = setTimeout(() => {
    reject(new Error('Timed out waiting for the LVCE server to start'))
  }, 30_000)
  child.once('error', reject)
  child.once('exit', (exitCode) => {
    reject(new Error(`LVCE server exited early with code ${exitCode}`))
  })
  child.once('message', () => resolve())
  try {
    await promise
    return child
  } finally {
    clearTimeout(timer)
  }
}

const waitForSavedFile = async (filePath, expectedContent) => {
  let actualContent = ''
  for (let attempt = 0; attempt < 100; attempt++) {
    actualContent = await readFile(filePath, 'utf8')
    if (actualContent === expectedContent) {
      return
    }
    await sleep(100)
  }
  throw new Error(
    `Expected SSH-backed file content ${JSON.stringify(expectedContent)}, got ${JSON.stringify(actualContent)}`,
  )
}

const promptPlaceholder =
  'Enter SSH host (for example user@example.com or ssh -p 2222 user@example.com)'

const openPromptScenario = async (page, port) => {
  const response = await page.goto(
    `http://localhost:${port}/tests/remote-ssh.connect.html`,
  )
  if (!response?.ok()) {
    throw new Error(`Remote SSH test page returned HTTP ${response?.status()}`)
  }
  const quickInput = page.locator('.QuickPick input')
  try {
    await expect(quickInput).toBeVisible({ timeout: 30_000 })
  } catch (error) {
    const body = await page
      .locator('body')
      .innerText()
      .catch(() => '')
    throw new Error(
      `Remote SSH prompt did not open at ${page.url()}; page text: ${JSON.stringify(body.slice(0, 4000))}`,
      { cause: error },
    )
  }
  await expect(quickInput).toHaveAttribute('placeholder', promptPlaceholder, {
    timeout: 30_000,
  })
  await expect(page.locator('#TestOverlay[data-state="pass"]')).toBeVisible({
    timeout: 30_000,
  })
  return quickInput
}

const openSshOutput = async (page) => {
  const outputTab = page.locator('.PanelTab[name="Output"]')
  if (!(await outputTab.isVisible())) {
    await page.keyboard.press('Control+Backquote')
  }
  await outputTab.click()
  const select = page.locator('[name="output"]')
  await expect(select.locator('option[value="remote-ssh"]')).toHaveText(
    'Remote SSH',
  )
  // Capture only channel selection metadata: no workspace paths or log text.
  await page.evaluate(() => {
    const entries = []
    const record = (kind) => {
      if (entries.length >= 100) return
      const element = document.querySelector('[name="output"]')
      entries.push({ kind, time: performance.now(), value: element?.value })
    }
    const onChange = (event) => {
      if (event.target.matches('[name="output"]')) record(event.type)
    }
    document.addEventListener('input', onChange, true)
    document.addEventListener('change', onChange, true)
    const observer = new MutationObserver(() => record('mutation'))
    observer.observe(document.querySelector('[name="output"]').parentElement, {
      attributes: true,
      childList: true,
      subtree: true,
    })
    record('before-select')
    globalThis.sshOutputDiagnostic = {
      entries,
      dispose() {
        observer.disconnect()
        document.removeEventListener('input', onChange, true)
        document.removeEventListener('change', onChange, true)
      },
    }
  })
  try {
    await select.selectOption('remote-ssh')
    await expect(select).toHaveValue('remote-ssh')
  } finally {
    console.log(
      'SSH output selection:',
      await page.evaluate(() => {
        const diagnostic = globalThis.sshOutputDiagnostic
        diagnostic.dispose()
        delete globalThis.sshOutputDiagnostic
        return diagnostic.entries
      }),
    )
  }
  return page.locator('.OutputContent')
}

// Workspace-scoped channels are hidden after a failed local connection. Inspect
// the owning extension's persisted diagnostics without forcing its UI visible.
const getSshOutputLogs = async (page) => {
  const worker = page
    .workers()
    .find((candidate) =>
      candidate
        .url()
        .includes('/extensions/builtin.remote-ssh/dist/remoteSshMain.js'),
    )
  expect(worker).toBeDefined()
  return worker.evaluate(async () => {
    const database = await new Promise((resolve) => {
      const request = indexedDB.open('lvce-output-channels')
      request.onupgradeneeded = () => request.transaction.abort()
      request.onerror = () => resolve(undefined)
      request.onsuccess = () => resolve(request.result)
    })
    if (!database) return ''
    try {
      const transaction = database.transaction('chunks', 'readonly')
      const chunks = await new Promise((resolve, reject) => {
        const request = transaction.objectStore('chunks').getAll()
        request.onerror = () => reject(request.error)
        request.onsuccess = () => resolve(request.result)
      })
      return chunks
        .filter(
          (chunk) =>
            chunk.channelId === 'remote-ssh' &&
            chunk.extensionPath === location.pathname,
        )
        .map((chunk) => chunk.text)
        .join('')
    } finally {
      database.close()
    }
  })
}

const verifyHttpPortForwarding = async (
  sshServer,
  remoteArtifacts,
  homeRoot,
) => {
  const getResponseText = (port) =>
    new Promise((resolve, reject) => {
      const request = getHttp(
        { agent: false, hostname: '127.0.0.1', port },
        (response) => {
          const chunks = []
          response.on('data', (chunk) => chunks.push(chunk))
          response.once('end', () => resolve(Buffer.concat(chunks).toString()))
        },
      )
      request.once('error', reject)
    })
  const firstHttpServer = createHttpServer((_request, response) => {
    response.end('first-remote-port')
  })
  const secondHttpServer = createHttpServer((_request, response) => {
    response.end('second-remote-port')
  })
  const listen = (server) =>
    new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  await Promise.all([listen(firstHttpServer), listen(secondHttpServer)])
  const firstAddress = firstHttpServer.address()
  const secondAddress = secondHttpServer.address()
  if (
    !firstAddress ||
    typeof firstAddress === 'string' ||
    !secondAddress ||
    typeof secondAddress === 'string'
  ) {
    throw new Error('Could not start the Remote SSH forwarding HTTP fixtures')
  }
  const uri = toRemoteSshUri(sshServer.fixture.target)
  const location = parseRemoteSshUri(uri)
  const otherWorkspace = {
    ...location,
    path: `${location.path}/another-workspace`,
  }
  const env = { ...sshServer.env, ...remoteArtifacts.env, HOME: homeRoot }
  const oldEnv = new Map(Object.keys(env).map((key) => [key, process.env[key]]))
  Object.assign(process.env, env)
  // Load this second client after its artifact environment is established.
  // It intentionally uses the older development installation, separately from the UI.
  const { forwardPort, getForwardedPorts, stopForwardPort } =
    await import('../../node/src/parts/SshTransport/SshTransport.ts')
  const { dispose: disposeSshProcesses } =
    await import('../../node/src/parts/SshProcessRegistry/SshProcessRegistry.ts')
  let forwardedPort
  let secondForwardedPort
  try {
    forwardedPort = await forwardPort(location, firstAddress.port)
    secondForwardedPort = await forwardPort(location, secondAddress.port)
    const sharedForward = await forwardPort(otherWorkspace, firstAddress.port)
    expect(sharedForward).toEqual(forwardedPort)
    expect(await getForwardedPorts(location)).toContainEqual(forwardedPort)
    expect(await getForwardedPorts(otherWorkspace)).toContainEqual(
      forwardedPort,
    )
    expect(await getResponseText(forwardedPort.localPort)).toBe(
      'first-remote-port',
    )
    expect(await getResponseText(secondForwardedPort.localPort)).toBe(
      'second-remote-port',
    )
    await stopForwardPort(location, firstAddress.port)
    expect(await getForwardedPorts(location)).not.toContainEqual(forwardedPort)
    expect(await getForwardedPorts(otherWorkspace)).toContainEqual(
      forwardedPort,
    )
    expect(await getResponseText(forwardedPort.localPort)).toBe(
      'first-remote-port',
    )
    await stopForwardPort(otherWorkspace, firstAddress.port)
    await expect(getResponseText(forwardedPort.localPort)).rejects.toThrow()
    expect(await getResponseText(secondForwardedPort.localPort)).toBe(
      'second-remote-port',
    )
    console.log(
      `PASS remote HTTP port forwarding ${firstAddress.port} -> ${forwardedPort.localPort}`,
    )
  } finally {
    if (forwardedPort) {
      await stopForwardPort(location, firstAddress.port).catch(() => {})
    }
    await disposeSshProcesses()
    if (secondForwardedPort) {
      await expect(
        getResponseText(secondForwardedPort.localPort),
      ).rejects.toThrow()
    }
    for (const [key, value] of oldEnv) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
    await Promise.all([
      closeServer(firstHttpServer),
      closeServer(secondHttpServer),
    ])
  }
}

const expectConfiguredHosts = async (page, expectedHosts) => {
  await expect(page.locator('.QuickPickItemLabel')).toHaveText(expectedHosts, {
    timeout: 30_000,
  })
  await expect(page.locator('.QuickPickItemDescription')).toHaveText(
    expectedHosts.map(() => 'SSH config'),
    { timeout: 30_000 },
  )
}

const expectTextInputFallback = async (page) => {
  await expect(page.locator('.QuickPickItemLabel')).toHaveCount(0)
}

const getSshMasterProcesses = async (port) => {
  const pids = []
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/.test(entry)) {
      continue
    }
    try {
      const name = await readFile(`/proc/${entry}/comm`, 'utf8')
      const args = (await readFile(`/proc/${entry}/cmdline`, 'utf8')).split(
        '\0',
      )
      const portIndex = args.indexOf('-p')
      if (
        name.trim() === 'ssh' &&
        args.includes('-M') &&
        args.some((arg) => arg.includes('lvce-remote-ssh-')) &&
        portIndex !== -1 &&
        args[portIndex + 1] === port
      ) {
        pids.push(Number(entry))
      }
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ESRCH') {
        throw error
      }
    }
  }
  return pids
}

// Abruptly ending the SSH session must reconnect the open workspace without
// user interaction.
const expectAutomaticReconnect = async (page, sshServer, workspacePath) => {
  const port = /-p (\d+)/.exec(sshServer.fixture.target)?.[1]
  expect(port).toBeDefined()
  const masters = await getSshMasterProcesses(port)
  expect(masters.length).toBeGreaterThan(0)
  const connectionCount = sshServer.getConnectionCount()
  for (const pid of masters) {
    process.kill(pid, 'SIGKILL')
  }
  await expect(async () => {
    const logs = await getSshOutputLogs(page)
    expect(logs).toContain('Lost connection to SSH workspace remote-ssh://')
    expect(logs).toMatch(
      /Reconnected to SSH workspace remote-ssh:\/\/\S+ in \d+ ms/,
    )
  }).toPass({ timeout: 60_000 })
  expect(sshServer.getConnectionCount()).toBeGreaterThan(connectionCount)
  await expect(page.locator('.WorkspaceProgressDialog')).toHaveCount(0)
  const fileName = 'created-after-reconnect.txt'
  await writeFile(join(workspacePath, fileName), 'REMOTE_RECONNECT_SENTINEL')
  await page.keyboard.press('Control+p')
  const fileSearch = page.locator('.QuickPick input')
  await expect(fileSearch).toBeVisible()
  await fileSearch.fill(fileName)
  await expect(page.locator('.QuickPick')).toContainText(fileName, {
    timeout: 30_000,
  })
  await page.keyboard.press('Enter')
  await expect(page.locator('.QuickPick')).toHaveCount(0)
  await expect(page.locator('.Editor')).toContainText(
    'REMOTE_RECONNECT_SENTINEL',
    { timeout: 30_000 },
  )
  console.log('PASS automatic reconnect after the SSH session was killed')
}

const recordDownloadStatusItems = async (page) => {
  // Downloads of small fixtures finish quickly, so record every rendered
  // download item instead of racing a visibility assertion.
  await page.evaluate(() => {
    const seen = []
    globalThis.__remoteSshDownloadStatusItems = seen
    const record = () => {
      for (const item of document.querySelectorAll('.StatusBarItem')) {
        const text = item.textContent || ''
        if (!text.startsWith('Downloading: ')) {
          continue
        }
        const entry = `${text}|${item.querySelector('.Spinning') ? 'spinning' : 'static'}`
        if (!seen.includes(entry)) {
          seen.push(entry)
        }
      }
    }
    new MutationObserver(record).observe(document.body, {
      attributes: true,
      characterData: true,
      childList: true,
      subtree: true,
    })
    record()
  })
}

const downloadFromExplorer = async (page, label) => {
  await page
    .locator(`.TreeItem[aria-label="${label}"]`)
    .click({ button: 'right' })
  const menuItem = page.locator('.MenuItem').filter({ hasText: /^Download$/ })
  await expect(menuItem).toBeVisible({ timeout: 10_000 })
  await menuItem.click()
  await expect(menuItem).toHaveCount(0)
}

const verifyExplorerDownloads = async (page, downloadDir, initialContent) => {
  await recordDownloadStatusItems(page)
  await downloadFromExplorer(page, 'folder')
  await expect
    .poll(
      () =>
        readFile(join(downloadDir, 'folder', 'nested.txt'), 'utf8').catch(
          () => '',
        ),
      { timeout: 30_000 },
    )
    .toBe('nested')
  // Concurrent downloads of the same file keep both copies.
  await downloadFromExplorer(page, 'file.txt')
  await downloadFromExplorer(page, 'file.txt')
  await expect
    .poll(async () => (await readdir(downloadDir)).toSorted(), {
      timeout: 30_000,
    })
    .toEqual(['file (1).txt', 'file.txt', 'folder'])
  for (const name of ['file.txt', 'file (1).txt']) {
    await expect
      .poll(() => readFile(join(downloadDir, name), 'utf8'), {
        timeout: 10_000,
      })
      .toBe(initialContent)
  }
  await expect(
    page.locator('.StatusBarItem').filter({ hasText: 'Downloading:' }),
  ).toHaveCount(0, { timeout: 10_000 })
  const seen = await page.evaluate(
    () => globalThis.__remoteSshDownloadStatusItems,
  )
  expect(seen).toContain('Downloading: folder|spinning')
  expect(seen).toContain('Downloading: file.txt|spinning')
  expect(seen.some((entry) => entry.endsWith('|static'))).toBe(false)
  console.log(
    'PASS explorer download: spinning status bar item shown and removed',
  )
}

const runRealSshTest = async () => {
  const sshServer = await createSshServer()
  if (!sshServer) {
    return
  }

  const warmFolders = Array.from(
    { length: 5 },
    (_, index) => `warm-${index + 1}`,
  )
  const cliWorkspacePath = join(
    sshServer.fixture.workspacePath,
    'cli-workspace',
  )
  await Promise.all([
    ...warmFolders.map(async (folder, index) => {
      const folderPath = join(sshServer.fixture.workspacePath, folder)
      await mkdir(folderPath)
      await writeFile(join(folderPath, `child-${index + 1}.txt`), folder)
    }),
    mkdir(cliWorkspacePath).then(() =>
      writeFile(
        join(cliWorkspacePath, 'opened-by-remote-cli.txt'),
        'remote cli workspace',
      ),
    ),
  ])

  const runtimeParent =
    process.env.LVCE_REMOTE_SSH_TEST_RUNTIME_PARENT || tmpdir()
  const runtimeRoot = await mkdtemp(
    join(runtimeParent, 'lvce-remote-ssh-runtime-'),
  )
  let installationVersion = 'dev'
  let browser
  let page
  let artifactServer
  let getArtifactRequestCount
  let installedExtensionPaths = []
  let lvceServer
  let remoteRoot
  let staticConfigContent
  let staticConfigPath
  try {
    const prepared = await prepareExtensions(runtimeRoot)
    installationVersion = prepared.installationVersion
    const remoteArtifacts = await createRemoteServerArtifacts(runtimeRoot, {
      serverArchiveDelayMs: 3_000,
    })
    artifactServer = remoteArtifacts.artifactServer
    getArtifactRequestCount = remoteArtifacts.getRequestCount
    remoteRoot = remoteArtifacts.remoteRoot
    installedExtensionPaths = prepared.installedExtensionPaths
    staticConfigContent = prepared.staticConfigContent
    staticConfigPath = prepared.staticConfigPath
    const configRoot = join(runtimeRoot, 'config')
    const cacheRoot = join(runtimeRoot, 'cache')
    const dataRoot = join(runtimeRoot, 'data')
    const homeRoot = join(runtimeRoot, 'home')
    const downloadRoot = join(runtimeRoot, 'downloads')
    const sshRoot = join(homeRoot, '.ssh')
    const sshConfigPath = join(sshRoot, 'config')
    await Promise.all([
      mkdir(configRoot),
      mkdir(cacheRoot),
      mkdir(dataRoot),
      mkdir(sshRoot, { recursive: true }),
    ])
    await writeFile(
      sshConfigPath,
      [
        'Host work staging',
        '  HostName example.com',
        'Host *.internal !blocked wildcard-safe',
        '  HostName internal.example.com',
        'Host WORK',
        '',
      ].join('\n'),
    )
    const port = await getAvailablePort()
    lvceServer = await startLvceServer({
      env: {
        ...sshServer.env,
        ...remoteArtifacts.env,
        BUILTIN_EXTENSIONS_PATH: prepared.builtinExtensionsPath,
        HOME: homeRoot,
        XDG_CACHE_HOME: cacheRoot,
        XDG_CONFIG_HOME: configRoot,
        XDG_DATA_HOME: dataRoot,
        XDG_DOWNLOAD_DIR: downloadRoot,
      },
      onlyExtensionPath: undefined,
      port,
    })
    browser = await chromium.launch({
      headless: process.argv.includes('--headless'),
    })
    page = await browser.newPage()
    const socketUrls = []
    const sockets = []
    page.on('websocket', (socket) => {
      sockets.push(socket)
      socketUrls.push(new URL(socket.url()))
    })
    page.on('console', (message) => {
      if (message.type() === 'error') {
        console.error(
          `[browser:${message.type()}] ${message.text()} ${JSON.stringify(message.location())}`,
        )
      }
    })
    page.on('pageerror', (error) => {
      console.error(`[browser] ${error}`)
    })
    await openPromptScenario(page, port)
    await expectConfiguredHosts(page, ['work', 'staging', 'wildcard-safe'])

    await writeFile(sshConfigPath, 'Host "unterminated\n')
    await openPromptScenario(page, port)
    await expectTextInputFallback(page)

    await writeFile(sshConfigPath, 'Host *\nHost *.example.com\n')
    await openPromptScenario(page, port)
    await expectTextInputFallback(page)

    await writeFile(sshConfigPath, '')
    await openPromptScenario(page, port)
    await expectTextInputFallback(page)

    await writeFile(sshConfigPath, 'Host unreadable\n')
    await chmod(sshConfigPath, 0o000)
    await openPromptScenario(page, port)
    await expectTextInputFallback(page)
    await chmod(sshConfigPath, 0o600)

    await rm(sshConfigPath)
    await openPromptScenario(page, port)
    await expectTextInputFallback(page)

    await writeFile(sshConfigPath, 'Host work staging\n')
    // The original error scenarios cleared their temporary server installation
    // before the successful connect below. Keep the same clean install here
    // while deferring Output UI checks until after terminal/reconnect coverage.
    await rm(remoteRoot, { force: true, recursive: true })
    await openPromptScenario(page, port)
    await page.keyboard.press('Escape')
    const quickInput = page.locator('.QuickPick input')
    await expect(quickInput).toHaveCount(0)
    await page.keyboard.press('Control+Shift+P')
    await expect(quickInput).toHaveValue('>')
    await expect(page.locator('.QuickPickItemLabel').first()).toBeVisible()
    await quickInput.fill('>SSH: Connect')
    await page
      .locator('.QuickPickItemLabel')
      .filter({ hasText: /^SSH: Connect$/ })
      .click()
    await expect(quickInput).toHaveAttribute('placeholder', promptPlaceholder)
    await expectConfiguredHosts(page, ['work', 'staging'])
    await quickInput.fill(sshServer.fixture.target)
    await page.keyboard.press('Enter')

    const workspaceProgress = page.locator('.WorkspaceProgressDialog')
    await expect(workspaceProgress).toBeVisible()
    await expect(page.locator('.WorkspaceProgressStage')).toHaveText(
      `Installing the LVCE Editor server… (${prepared.installationVersion})`,
      { timeout: 30_000 },
    )

    const remoteFile = page.locator('.TreeItem[aria-label="file.txt"]')
    await expect(remoteFile).toBeVisible({ timeout: 30_000 })
    const connectionCount = sshServer.getConnectionCount()
    const remoteFolder = page.locator('.TreeItem[aria-label="folder"]')
    await remoteFolder.click()
    await expect(
      page.locator('.TreeItem[aria-label="nested.txt"]'),
    ).toBeVisible({
      timeout: 5_000,
    })
    const folderReadDurations = []
    for (const [index, folder] of warmFolders.entries()) {
      const start = performance.now()
      await page.locator(`.TreeItem[aria-label="${folder}"]`).click()
      await expect(
        page.locator(`.TreeItem[aria-label="child-${index + 1}.txt"]`),
      ).toBeVisible({ timeout: 1_000 })
      folderReadDurations.push(performance.now() - start)
    }
    const sortedDurations = folderReadDurations.toSorted((a, b) => a - b)
    const median = sortedDurations[Math.floor(sortedDurations.length / 2)]
    const p95 = sortedDurations[Math.ceil(sortedDurations.length * 0.95) - 1]
    console.log(
      `Warm remote folder expansion: median ${median.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms`,
    )
    expect(median).toBeLessThanOrEqual(500)
    expect(p95).toBeLessThanOrEqual(1_000)
    expect(sshServer.getConnectionCount()).toBe(connectionCount)
    expect(sshServer.getOutput()).not.toContain('python')
    expect(getArtifactRequestCount()).toBe(2)
    await verifyExplorerDownloads(
      page,
      downloadRoot,
      sshServer.fixture.initialContent,
    )
    expect(sshServer.getConnectionCount()).toBe(connectionCount)
    for (let attempt = 0; attempt < 2; attempt++) {
      await page.keyboard.press('Control+p')
      const fileSearch = page.locator('.QuickPick input')
      await expect(fileSearch).toBeVisible()
      await fileSearch.fill('file.txt')
      await expect(page.locator('.QuickPick')).toContainText('file.txt')
      await page.keyboard.press('Enter')
      await expect(page.locator('.QuickPick')).toHaveCount(0)
      await expect(page.locator('.Editor')).toContainText(
        sshServer.fixture.initialContent,
      )
    }
    const editor = page.locator('.Editor')
    await expect(editor).toContainText(sshServer.fixture.initialContent, {
      timeout: 30_000,
    })
    const editorInput = page.locator('.EditorInput textarea')
    await expect(editorInput).toBeVisible({ timeout: 30_000 })
    await editorInput.focus()
    await expect(editorInput).toBeFocused()
    await editorInput.press('Control+End')
    await page.keyboard.type(
      sshServer.fixture.updatedContent.slice(
        sshServer.fixture.initialContent.length,
      ),
    )
    await expect(editor).toContainText(sshServer.fixture.updatedContent, {
      timeout: 30_000,
    })
    await page.keyboard.press('Control+S')

    await waitForSavedFile(sshServer.filePath, sshServer.fixture.updatedContent)

    await page.keyboard.press('Control+Backquote')
    await page.locator('.PanelTab[name="Terminals"]').click()
    const terminal = page.locator('.XtermTerminal')
    await expect(terminal).toBeVisible({ timeout: 30_000 })
    await expect(terminal).toContainText(/[$#]\s*$/, { timeout: 30_000 })
    const terminalInput = terminal.locator('.xterm-helper-textarea')
    await expect(async () => {
      await terminal.click()
      await expect(terminalInput).toBeFocused({ timeout: 1_000 })
    }).toPass({ timeout: 10_000 })
    await terminalInput.pressSequentially(
      'pwd; printf "REMOTE_TERMINAL_SENTINEL:%s\\n" "$LVCE_REMOTE_SSH_E2E_MARKER"',
      { delay: 20 },
    )
    await page.keyboard.press('Enter')
    await expect(terminal).toContainText(
      `REMOTE_TERMINAL_SENTINEL:${sshServer.fixture.remoteTerminalMarker}`,
      { timeout: 30_000 },
    )
    await expect(terminal).toContainText(sshServer.fixture.workspacePath, {
      timeout: 30_000,
    })
    await terminalInput.pressSequentially('command -v lvce', { delay: 20 })
    await page.keyboard.press('Enter')
    await expect(terminal).toContainText(
      `/bin/${prepared.installationVersion}/lvce`,
      { timeout: 30_000 },
    )
    await terminalInput.pressSequentially(
      `printf 'REMOTE_CLI_VERSION:'; lvce -v`,
      { delay: 20 },
    )
    await page.keyboard.press('Enter')
    await expect(terminal).toContainText(
      `REMOTE_CLI_VERSION:${prepared.frontendVersion}`,
      {
        timeout: 30_000,
      },
    )

    await page.keyboard.press('Control+Shift+F')
    const search = page.locator('.Search')
    await expect(search).toBeVisible({ timeout: 30_000 })
    const searchInput = search.locator('textarea[name="SearchValue"]')
    await searchInput.fill('REMOTE_SEARCH_SENTINEL')
    await expect(search.locator('[role="status"]')).toHaveText(
      '1 result in 1 file',
      {
        timeout: 30_000,
      },
    )
    await expect(search).toContainText('search.txt')
    await expect(search).not.toContainText('ignored.txt')

    await page.keyboard.press('Control+Shift+G')
    const sourceControl = page.locator('.SourceControl')
    await expect(sourceControl).toBeVisible({ timeout: 30_000 })
    await expect(sourceControl).toContainText('file.txt', { timeout: 30_000 })
    await expect(
      page.getByRole('button', { exact: true, name: 'main' }),
    ).toBeVisible({ timeout: 30_000 })

    const gitScenario = process.env.LVCE_REMOTE_SSH_TEST_GIT_SCENARIO
    if (gitScenario) {
      const { test } = await import(pathToFileURL(gitScenario).href)
      await test({ page, expect, sshServer, port, socketUrls, sockets })
    }

    await verifyHttpPortForwarding(sshServer, remoteArtifacts, homeRoot)
    const installedBackend = JSON.parse(
      await readFile(
        join(
          remoteRoot,
          'servers',
          prepared.installationVersion,
          'lvce-server/node_modules/@lvce-editor/server/package.json',
        ),
        'utf8',
      ),
    )
    expect(installedBackend.version).toBe(prepared.frontendVersion)
    // The forwarding client still uses the older bootstrap installation.
    await access(
      join(remoteRoot, 'servers', 'dev', 'lvce-remote-ssh-server.mjs'),
    )

    const localServiceSockets = socketUrls.filter((url) =>
      ['/websocket/shared-process', '/websocket/file-system-process'].includes(
        url.pathname,
      ),
    )
    expect(localServiceSockets.length).toBeGreaterThan(0)
    for (const url of localServiceSockets) {
      expect(url.port).toBe(String(port))
    }
    for (const type of ['terminal-process', 'extension-node-process']) {
      expect(
        socketUrls.some(
          (url) =>
            url.pathname === `/websocket/${type}` && url.port !== String(port),
        ),
      ).toBe(true)
    }

    const pageCount = page.context().pages().length
    await page.keyboard.press('Control+Shift+E')
    await expect(remoteFile).toBeVisible()
    await page.locator('.PanelTab[name="Terminals"]').click()
    await expect(async () => {
      await terminal.click()
      await expect(terminalInput).toBeFocused({ timeout: 1_000 })
    }).toPass({ timeout: 10_000 })
    await terminalInput.pressSequentially(
      `lvce ${cliWorkspacePath}; printf 'REMOTE_CLI_EXIT:%s\\n' "$?"`,
      {
        delay: 20,
      },
    )
    await page.keyboard.press('Enter')
    await expect(
      page.locator('.TreeItem[aria-label="opened-by-remote-cli.txt"]'),
    ).toBeVisible({ timeout: 30_000 })
    await page.locator('.PanelTab[name="Terminals"]').click()
    // Switching workspaces retires the terminal that initiated the request.
    // Verify the installed launcher's exit status independently of that shell.
    await runProcessChecked(
      join(remoteRoot, 'bin', prepared.installationVersion, 'lvce'),
      [cliWorkspacePath],
    )
    const switchOutput = await openSshOutput(page)
    const cliWorkspaceUri = new URL(toRemoteSshUri(sshServer.fixture.target))
    cliWorkspaceUri.pathname = cliWorkspacePath
    await expect(switchOutput).toContainText(
      `Switching SSH workspace to ${cliWorkspaceUri.href}`,
    )
    expect(page.context().pages()).toHaveLength(pageCount)
    const reconnectDownloads = getArtifactRequestCount()
    await page.reload()
    const reconnectInput = page.locator('.QuickPick input')
    await expect(reconnectInput).toBeVisible({ timeout: 30_000 })
    await expect(reconnectInput).toHaveAttribute(
      'placeholder',
      promptPlaceholder,
    )
    await expectConfiguredHosts(page, ['work', 'staging'])
    const reconnectTarget = new URL(toRemoteSshUri(sshServer.fixture.target))
    reconnectTarget.protocol = 'ssh:'
    reconnectTarget.pathname = cliWorkspacePath
    await reconnectInput.fill(reconnectTarget.href)
    await page.keyboard.press('Enter')
    await expect(
      page.locator('.TreeItem[aria-label="opened-by-remote-cli.txt"]'),
    ).toBeVisible({ timeout: 30_000 })
    expect(getArtifactRequestCount()).toBe(reconnectDownloads)
    const connectionOutput = await openSshOutput(page)
    await expect(connectionOutput).toContainText(
      /(?:Connecting to SSH host|Restoring SSH connection to) remote-ssh:\/\//,
    )
    await expect(connectionOutput).toContainText(
      'Opening SSH workspace remote-ssh://',
    )
    await expect(connectionOutput).toContainText(
      /Connected to SSH workspace remote-ssh:\/\/\S+ in \d+ ms/,
    )
    const logs = await connectionOutput.innerText()
    expect(
      logs.search(/Connecting to SSH host|Restoring SSH connection to/),
    ).toBeLessThan(logs.indexOf('Opening SSH workspace'))
    expect(logs.indexOf('Opening SSH workspace')).toBeLessThan(
      logs.indexOf('Connected to SSH workspace'),
    )
    expect(logs).not.toContain('token=')
    console.log(
      'PASS live SSH output channel: progress and connection duration',
    )
    await expectAutomaticReconnect(page, sshServer, cliWorkspacePath)
    // The error fixture writes a file at remoteRoot to simulate a blocked
    // install, so clear the successful server installation before running it.
    await rm(remoteRoot, { force: true, recursive: true })
    await runConnectionErrorScenarios(
      sshServer,
      remoteRoot,
      async (target, code, detail) => {
        const input = await openPromptScenario(page, port)
        await input.fill(target)
        await page.keyboard.press('Enter')
        const notification = page
          .locator('.NotificationMessage')
          .filter({ hasText: 'Failed to connect to SSH target:' })
          .first()
        await expect(notification).toBeVisible({ timeout: 45_000 })
        await expect(notification).toContainText(detail)
        await expect(notification).toContainText(code)
        await expect(
          page.locator('.TreeItem[aria-label="file.txt"]'),
        ).toHaveCount(0)
        const outputTab = page.locator('.PanelTab[name="Output"]')
        if (!(await outputTab.isVisible()))
          await page.keyboard.press('Control+Backquote')
        await outputTab.click()
        const select = page.locator('[name="output"]')
        await expect(select.locator('option').first()).toHaveText(
          'Main Process',
        )
        await expect(select.locator('option[value="remote-ssh"]')).toHaveCount(
          0,
        )
        await expect(async () => {
          const logs = await getSshOutputLogs(page)
          expect(logs).toContain('ERROR: Failed to connect to SSH target:')
          expect(logs).toContain(detail)
          expect(logs).toContain(code)
          expect(logs).not.toContain('Connected to SSH workspace')
        }).toPass({ timeout: 5_000 })
        console.log(`PASS error notification and output channel: ${code}`)
      },
      prepared.installationVersion,
    )
    console.log(
      `PASS exact backend ${prepared.frontendVersion}, terminal CLI, and equal-version reconnect`,
    )
  } catch (error) {
    if (page) {
      await page
        .screenshot({
          path: join(repositoryRoot, '.tmp', 'remote-ssh-e2e-failure.png'),
        })
        .catch(() => {})
      console.error(
        'Workspace UI:',
        await page
          .locator('.TreeItem')
          .allTextContents()
          .catch(() => []),
      )
      console.error('Workspace URL:', page.url())
    }
    if (remoteRoot) {
      const serverLog = await readFile(
        join(remoteRoot, 'run', `server-${installationVersion}.log`),
        'utf8',
      ).catch(() => '')
      console.error(`Remote server log:\n${serverLog}`)
    }
    console.error(`SSH server log:\n${sshServer.getOutput()}`)
    throw error
  } finally {
    await cleanup([
      async () => browser?.close(),
      async () => stopProcess(lvceServer),
      async () => stopRemoteServer(remoteRoot),
      async () => sshServer.dispose(),
      async () => closeServer(artifactServer),
      async () => {
        if (staticConfigPath && staticConfigContent) {
          await writeFile(staticConfigPath, staticConfigContent)
        }
      },
      async () => {
        for (const installedExtensionPath of installedExtensionPaths) {
          await rm(installedExtensionPath, { force: true, recursive: true })
        }
      },
      async () => rm(runtimeRoot, { force: true, recursive: true }),
    ])
  }
}

const main = async () => {
  if (process.platform === 'linux') {
    await runRealSshTest()
    return
  }
  const exitCode = await runPromptTest()
  if (exitCode !== 0) {
    process.exitCode = exitCode
  }
}

try {
  await main()
  process.exit(0)
} catch (error) {
  console.error(error)
  process.exit(1)
}
