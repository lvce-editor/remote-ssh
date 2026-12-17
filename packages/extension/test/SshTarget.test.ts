import { expect, test } from '@jest/globals'
import { toRemoteSshUri } from '../src/parts/SshTarget/SshTarget.ts'

test.each([
  ['example.com', 'remote-ssh://example.com/'],
  ['user@example.com', 'remote-ssh://user@example.com/'],
  ['example.com:/work/project', 'remote-ssh://example.com/work/project'],
  ['ssh example.com', 'remote-ssh://example.com/'],
  ['ssh -p 2222 user@example.com', 'remote-ssh://user@example.com:2222/'],
  ['ssh -l user example.com', 'remote-ssh://user@example.com/'],
  ['ssh://user@example.com:2222/work', 'remote-ssh://user@example.com:2222/work'],
  ['[2001:db8::1]', 'remote-ssh://[2001:db8::1]/'],
])('maps %p to %p', (input, expected) => {
  expect(toRemoteSshUri(input)).toBe(expected)
})

test.each([
  ['', 'SSH host is required'],
  ['ssh', 'SSH host is required'],
  ['ssh -i key example.com', 'Unsupported SSH option or argument: -i'],
  ['ssh one.example.com two.example.com', 'Unsupported SSH option or argument: one.example.com'],
  ['ssh -p 0 example.com', 'Invalid SSH port: 0'],
  ['ssh -p 70000 example.com', 'Invalid SSH port: 70000'],
  ['ssh -l user other@example.com', 'SSH user was specified more than once'],
  ['ssh://user:password@example.com', 'Passwords are not allowed in Remote SSH URIs'],
  ['ssh://-oProxyCommand%3Decho@example.com', 'SSH target must not start with a hyphen'],
  ['ssh://example.com/?token=secret', 'SSH host must not contain a query or fragment'],
])('rejects invalid target %p', (input, message) => {
  expect(() => toRemoteSshUri(input)).toThrow(message)
})
