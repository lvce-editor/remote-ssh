import { strictEqual } from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import { createSshServer } from 'e2e-helpers'
import { toRemoteSshUri } from '../../extension/src/parts/SshTarget/SshTarget.ts'

const getSshProcesses = async (ownerPid) => {
  const pids = []
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/.test(entry)) {
      continue
    }
    try {
      const name = await readFile(`/proc/${entry}/comm`, 'utf8')
      const command = await readFile(`/proc/${entry}/cmdline`, 'utf8')
      if (
        name.trim() === 'ssh' &&
        command.split('\0').includes('-M') &&
        command.includes(`lvce-remote-ssh-${ownerPid}-`)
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

// Losing the SSH session (network loss, sleep, a killed SSH client) must not
// end the workspace: the connection is re-established automatically.
if (process.platform === 'linux') {
  const ssh = await createSshServer()
  const root = await mkdtemp(join(tmpdir(), 'lvce-ssh-reconnect-'))
  const version = 'v0.24.0-editor-0.125.16'
  const backendScript = new URL(
    '../../../node_modules/@lvce-editor/server/src/server.js',
    import.meta.url,
  ).pathname
  const serverPids = new Set()
  let child
  try {
    const runtime = join(root, 'runtimes', 'test-node', 'bin')
    const directory = join(root, 'servers', version)
    const metadata = join(
      directory,
      'lvce-server/node_modules/@lvce-editor/server',
    )
    await mkdir(runtime, { recursive: true })
    await mkdir(metadata, { recursive: true })
    await symlink(process.execPath, join(runtime, 'node'))
    await build({
      bundle: true,
      entryPoints: [
        new URL('../../server/src/remoteSshServer.ts', import.meta.url)
          .pathname,
      ],
      outfile: join(directory, 'lvce-remote-ssh-server.mjs'),
      platform: 'node',
      format: 'esm',
      banner: {
        js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
      },
      external: ['node:*'],
      define: {
        __LVCE_REMOTE_SSH_SERVER_VERSION__: JSON.stringify(version),
        __LVCE_REMOTE_SSH_EDITOR_VERSION__: JSON.stringify('0.125.16'),
      },
    })
    await writeFile(
      join(directory, 'remote-ssh-installation.json'),
      JSON.stringify({ serverVersion: version }),
    )
    await writeFile(
      join(metadata, 'package.json'),
      JSON.stringify({ version: '0.125.16' }),
    )
    child = fork(
      new URL('./fixtures/reconnect-client.js', import.meta.url),
      [toRemoteSshUri(ssh.fixture.target)],
      {
        env: {
          ...ssh.env,
          LVCE_REMOTE_SSH_REMOTE_ROOT: root,
          LVCE_REMOTE_SSH_NODE_VERSION: 'test-node',
          LVCE_REMOTE_SSH_SERVER_VERSION: version,
          LVCE_REMOTE_SSH_BACKEND_SCRIPT: backendScript,
        },
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      },
    )
    const exited = once(child, 'exit')
    const messages = []
    const connected = Promise.withResolvers()
    child.on('message', (message) => {
      messages.push(message)
      if (message.type === 'connected') connected.resolve()
    })
    const timeout = setTimeout(() => child.kill('SIGKILL'), 90_000)
    try {
      const state = await Promise.race([
        connected.promise.then(() => 'connected'),
        exited.then(() => 'exit'),
      ])
      strictEqual(state, 'connected', 'client exited before connecting')
      const connectionsBefore = ssh.getConnectionCount()
      const masters = await getSshProcesses(child.pid)
      strictEqual(masters.length, 1, `SSH masters: ${masters.join(',')}`)
      // Simulate an abruptly lost connection.
      process.kill(masters[0], 'SIGKILL')
      const [code] = await exited
      strictEqual(code, 0, 'client failed to reconnect')
      const result = messages.find((message) => message.type === 'reconnected')
      strictEqual(Boolean(result), true)
      strictEqual(
        ssh.getConnectionCount() > connectionsBefore,
        true,
        'no new SSH session was established',
      )
      strictEqual(
        await readFile(
          join(ssh.fixture.workspacePath, 'after-reconnect.txt'),
          'utf8',
        ),
        'saved after reconnect',
      )
      console.log(
        `PASS real SSH reconnect: ${result.states.map((state) => `${state.status}${state.attempt ? `#${state.attempt}` : ''}`).join(' -> ')}`,
      )
    } finally {
      clearTimeout(timeout)
    }
  } finally {
    child?.kill('SIGKILL')
    for (const entry of await readdir(join(root, 'run')).catch(() => [])) {
      if (!entry.endsWith('.json')) continue
      try {
        const state = JSON.parse(
          await readFile(join(root, 'run', entry), 'utf8'),
        )
        serverPids.add(state.pid)
        serverPids.add(state.backendPid)
      } catch {}
    }
    for (const pid of serverPids) {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {}
    }
    await ssh.dispose()
    await rm(root, { recursive: true, force: true })
  }
}
