import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

test('DSH 0.3.0-alpha.1 and 0.3.0-rc.1 are admitted explicitly by each host package peer', () => {
  for (const name of [
    '@deepseek-ai/dsh-credentials',
    '@deepseek-ai/dsh-llm',
    '@deepseek-ai/dsh-llm-pi-ai',
    '@deepseek-ai/dsh-tools',
  ]) {
    const alternatives = manifest.peerDependencies[name].split(/\s*\|\|\s*/)
    assert.ok(alternatives.includes('>=0.3.0-alpha.1 <0.3.0-alpha.2'), name)
    assert.ok(alternatives.includes('0.3.0-rc.1'), name)
  }
})
