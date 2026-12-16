import * as SshConfigHosts from '../SshConfigHosts/SshConfigHosts.ts'
import * as SshDownload from '../SshDownload/SshDownload.ts'
import * as SshFileSystem from '../SshFileSystem/SshFileSystem.ts'
import * as SshProcessRegistry from '../SshProcessRegistry/SshProcessRegistry.ts'
import * as SshTransport from '../SshTransport/SshTransport.ts'
import * as SshWorkspace from '../SshWorkspace/SshWorkspace.ts'

export const commandMap = {
  'RemoteSsh.configure': SshTransport.configure,
  'RemoteSsh.dispose': async (): Promise<void> => {
    SshTransport.dispose()
    await SshProcessRegistry.dispose()
  },
  'SshConfigHosts.get': SshConfigHosts.getSshConfigHosts,
  'SshFileSystem.cancelConnect': SshFileSystem.cancelConnect,
  'SshFileSystem.connect': SshFileSystem.connect,
  'SshFileSystem.download': (uri: string): Promise<string> =>
    SshDownload.download(uri),
  'SshFileSystem.getDirectoryVersion': SshFileSystem.getDirectoryVersion,
  'SshFileSystem.getProgress': SshFileSystem.getProgress,
  'SshFileSystem.mkdir': SshFileSystem.mkdir,
  'SshFileSystem.readDirWithFileTypes': SshFileSystem.readDirWithFileTypes,
  'SshFileSystem.readFile': SshFileSystem.readFile,
  'SshFileSystem.remove': SshFileSystem.remove,
  'SshFileSystem.rename': SshFileSystem.rename,
  'SshFileSystem.stat': SshFileSystem.stat,
  'SshFileSystem.waitForOpenRequest': SshFileSystem.waitForOpenRequest,
  'SshFileSystem.writeFile': SshFileSystem.writeFile,
  'SshWorkspace.disposeWorkspace': SshWorkspace.disposeWorkspace,
  'SshWorkspace.forwardPort': SshWorkspace.forwardPort,
  'SshWorkspace.getForwardedPorts': SshWorkspace.getForwardedPorts,
  'SshWorkspace.request': SshWorkspace.request,
  'SshWorkspace.stopForwardPort': SshWorkspace.stopForwardPort,
  'SshWorkspace.waitForConnectionState': SshWorkspace.waitForConnectionState,
}
