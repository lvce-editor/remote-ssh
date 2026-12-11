import { notStrictEqual, strictEqual } from 'node:assert/strict'
import {
  connect,
  readFile,
  writeFile,
} from '../../../node/src/parts/SshFileSystem/SshFileSystem.ts'
import {
  connectWorkspaceBackend,
  dispose,
  waitForConnectionState,
} from '../../../node/src/parts/SshTransport/SshTransport.ts'
import { parse } from '../../../node/src/parts/RemoteSshUri/RemoteSshUri.ts'
import * as SshProcessRegistry from '../../../node/src/parts/SshProcessRegistry/SshProcessRegistry.ts'

const [uri] = process.argv.slice(2)
const location = parse(uri)

const read = async (name) => {
  return Buffer.from(await readFile(`${uri}/${name}`), 'base64').toString()
}

try {
  const backend = await connect(uri)
  await writeFile(`${uri}/before-disconnect.txt`, 'saved before disconnect')
  strictEqual(await read('before-disconnect.txt'), 'saved before disconnect')
  const states = []
  let version = 0
  const reconnected = (async () => {
    let duringOutage
    while (true) {
      const state = await waitForConnectionState(location, version)
      version = state.version
      states.push(state)
      if (state.status === 'reconnecting' && !duringOutage) {
        // Requests issued while the connection is down wait for the
        // replacement connection instead of failing.
        duringOutage = read('before-disconnect.txt')
      }
      if (state.status === 'connected' || state.status === 'disconnected') {
        return { duringOutage, state }
      }
    }
  })()
  process.send({ type: 'connected', backend })
  const { duringOutage, state } = await reconnected
  strictEqual(state.status, 'connected', JSON.stringify(states))
  strictEqual(states[0].status, 'reconnecting')
  strictEqual(await duringOutage, 'saved before disconnect')
  const updated = await connectWorkspaceBackend(location)
  notStrictEqual(updated.url, backend.url)
  await writeFile(`${uri}/after-reconnect.txt`, 'saved after reconnect')
  strictEqual(await read('after-reconnect.txt'), 'saved after reconnect')
  process.send({ type: 'reconnected', backend: updated, states })
} finally {
  dispose()
  await SshProcessRegistry.dispose()
}
