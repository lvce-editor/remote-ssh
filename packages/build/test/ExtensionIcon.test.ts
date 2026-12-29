import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { root } from '../src/root.ts'

const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

void test('declares a packaged PNG icon for builtin.remote-ssh', async () => {
  const extension = path.join(root, 'packages', 'extension')
  const manifest = JSON.parse(await readFile(path.join(extension, 'extension.json'), 'utf8')) as { icon?: string }
  ok(manifest.icon, 'extension.json must declare an icon')
  strictEqual(path.posix.extname(manifest.icon), '.png')
  ok(!path.isAbsolute(manifest.icon) && !manifest.icon.split('/').includes('..'), 'icon must be a relative path inside the extension')

  const content = await readFile(path.join(extension, manifest.icon))
  deepStrictEqual([...content.subarray(0, pngSignature.length)], pngSignature)
})
