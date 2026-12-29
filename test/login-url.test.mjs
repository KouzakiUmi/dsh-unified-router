import test from 'node:test'
import assert from 'node:assert/strict'
import { parseLoginUrl } from '../lib/login-url.js'

test('登录地址只允许 HTTPS 或本机回环 HTTP，并拒绝用户信息', () => {
  assert.equal(parseLoginUrl('https://example.com/login'), 'https://example.com/login')
  assert.equal(parseLoginUrl('http://127.0.0.1:3311/login'), 'http://127.0.0.1:3311/login')
  assert.equal(parseLoginUrl('http://localhost:3311/login'), 'http://localhost:3311/login')
  assert.equal(parseLoginUrl('http://[::1]:3311/login'), 'http://[::1]:3311/login')
  for (const value of ['http://example.com/login', 'http://127.0.0.1.evil.test/', 'javascript:alert(1)',
    'https://user:pass@example.com/', 'not a url', '', 'x'.repeat(4097)]) {
    assert.throws(() => parseLoginUrl(value), /登录地址无效/)
  }
})

test('expectedOrigin 同时限制来源与 hash，浏览器模式额外拒绝引号和换行', () => {
  assert.equal(parseLoginUrl('https://example.com/login?state=1', { expectedOrigin: 'https://example.com' }),
    'https://example.com/login?state=1')
  assert.throws(() => parseLoginUrl('https://example.com/login#code', { expectedOrigin: 'https://example.com' }), /登录地址无效/)
  assert.throws(() => parseLoginUrl('https://other.example/login', { expectedOrigin: 'https://example.com' }), /登录地址无效/)
  assert.equal(parseLoginUrl('https://example.com/login', { browser: true }), 'https://example.com/login')
  assert.throws(() => parseLoginUrl('https://example.com/"login', { browser: true }), /登录地址无效/)
  assert.throws(() => parseLoginUrl('https://example.com/\nlogin', { browser: true }), /登录地址无效/)
})
