import test from 'node:test'
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { startRelayPage } from '../lib/relay-page.js'

function call(port, path, { method = 'GET', host, contentType, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method,
      headers: { ...(host ? { host } : {}), ...(contentType ? { 'content-type': contentType } : {}) } }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

test('转接页：默认完整画面，可手动放大；Host/JSON 校验与断开终态', async t => {
  const inputs = []
  const state = { closed: false, disposed: 0 }
  const page = await startRelayPage({
    url: 'https://portal.example.test/login', viewport: { width: 1024, height: 800 },
    sessionFactory: async () => ({
      get closed() { return state.closed },
      async getFrame() { return { image: 'data:image/jpeg;base64,QUJD' } },
      async sendInput(event) { inputs.push(event); return { ok: true } },
      dispose() { state.disposed++ },
    }),
  })
  t.after(() => page.dispose())

  const html = await call(page.port, '/')
  assert.equal(html.status, 200)
  assert.match(html.body, /id="zoom"/)
  assert.match(html.body, /width:100%/)
  assert.match(html.body, /拖动可平移，点击暂停/)
  assert.doesNotMatch(html.body, /user-scalable=no|maximum-scale=1/)

  assert.equal((await call(page.port, '/', { host: 'evil.test' })).status, 403)
  assert.equal((await call(page.port, '/input', { method: 'POST', contentType: 'text/plain', body: '{"type":"click"}' })).status, 415)
  assert.equal(inputs.length, 0)
  assert.equal((await call(page.port, '/input', { method: 'POST', contentType: 'application/json', body: '{"type":"click","x":1,"y":2}' })).status, 200)
  assert.deepEqual(inputs, [{ type: 'click', x: 1, y: 2 }])

  assert.equal((await call(page.port, '/frame')).status, 200)
  state.closed = true
  assert.equal((await call(page.port, '/frame')).status, 410)
  page.dispose()
  assert.equal(state.disposed, 1)
})
