import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

test('DSH host compatibility declares only the actual minimum', () => {
  assert.equal(manifest.engines.dsh, '>=0.2.1-rc.2')
})

test('DSH peers retain prerelease tuple opt-ins without an upper bound', () => {
  for (const [name, range] of Object.entries(manifest.peerDependencies)) {
    if (!name.startsWith('@deepseek-ai/dsh-')) continue
    const alternatives = range.split(/\s*\|\|\s*/)
    assert.ok(alternatives.every(value => /^>=\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(value)), name)
    assert.ok(alternatives.includes('>=0.4.0-0'), name)
  }
})
