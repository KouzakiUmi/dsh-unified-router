import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { publicHttpsUrl, videoInputPlan, assertInputForm, sniffMediaType, resolveMediaInput, sessionAttachmentRef } from '../lib/media-input.js'
import { mockAttachments, mockSession } from './media-fixtures.mjs'

test('公网 HTTPS URL 校验：拒绝私网 / 回环 / 用户信息 / 非 443 / 超长', () => {
  assert.equal(publicHttpsUrl('https://cdn.example.com/a.mp4'), 'https://cdn.example.com/a.mp4')
  for (const bad of ['http://cdn.example.com/a', 'https://localhost/a', 'https://127.0.0.1/a', 'https://10.0.0.1/a',
    'https://192.168.1.1/a', 'https://172.16.0.1/a', 'https://169.254.1.1/a', 'https://[::1]/a', 'https://user:pass@cdn.example.com/a',
    'https://cdn.example.com:8443/a', 'https://cdn.example.com/a#frag', 'https://foo.local/a', '']) {
    assert.equal(publicHttpsUrl(bad), '', bad)
  }
})

test('视频输入纯本地校验：模式 / 互斥 / 数量 / P1 边界', () => {
  const model = { id: 'v', modes: ['text-to-video', 'image-to-video', 'reference-to-video'], maxReferenceImages: 2, inputTypes: { image: 'data-uri' } }
  assert.equal(videoInputPlan({ prompt: '猫' }, model).mode, 'text-to-video')
  assert.equal(videoInputPlan({ prompt: '猫', image: 'sha256:' + 'a'.repeat(64) }, model).mode, 'image-to-video')
  assert.equal(videoInputPlan({ prompt: '猫', reference_images: ['x'] }, model).mode, 'reference-to-video')
  assert.throws(() => videoInputPlan({ prompt: '' }, model), /视频描述/)
  assert.throws(() => videoInputPlan({ prompt: '猫', reference_videos: ['x'] }, model), /参考视频/)
  assert.throws(() => videoInputPlan({ prompt: '猫', reference_audios: ['x'] }, model), /参考音频/)
  assert.throws(() => videoInputPlan({ prompt: '猫', image: 'a', reference_images: ['b'] }, model), /不能同时/)
  assert.throws(() => videoInputPlan({ prompt: '猫', last_image: 'b' }, model), /尾帧/)
  assert.throws(() => videoInputPlan({ prompt: '猫', reference_images: ['a', 'b', 'c'] }, model), /最多 2/)
  assert.throws(() => videoInputPlan({ prompt: '猫' }, { id: 'v', modes: ['image-to-video'] }), /不支持 text-to-video/)
})

test('输入形态不匹配本地拒绝（不计费）', () => {
  const urlOnly = { id: 'v', inputTypes: { image: 'url' } }
  assertInputForm(urlOnly, 'image', 'url')
  assert.throws(() => assertInputForm(urlOnly, 'image', 'data-uri'), /只接受 url/)
  assert.throws(() => assertInputForm({ id: 'v' }, 'image', 'data-uri'), /不接受 image/)
})

test('魔数嗅探与附件解析（会话可见性）', async () => {
  const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(8)])
  assert.equal(sniffMediaType(wav), 'audio/wav')
  const attachments = mockAttachments()
  const ref = await attachments.saveImage({ data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]), name: 'a.png', mediaType: 'image/png' })
  const session = mockSession('s', [{ role: 'user', content: [{ type: 'image', attachment: ref }] }])
  const input = await resolveMediaInput({ attachmentId: ref.attachmentId, session, attachments, kind: 'image' })
  assert.equal(input.form, 'data-uri')
  assert.ok(input.value.startsWith('data:image/png;base64,'))
  // 不在当前会话的附件拒绝
  await assert.rejects(resolveMediaInput({ attachmentId: ref.attachmentId, session: mockSession('s', []), attachments, kind: 'image' }), /找不到该附件/)
  assert.throws(() => sessionAttachmentRef(session, 'bad-handle', 'image'), /句柄格式/)
})

test('批准目录本地文件：越界拒绝', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'media-input-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'a.wav')
  await writeFile(file, Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(8)]))
  const input = await resolveMediaInput({ filePath: file, allowedInputDirs: [dir], attachments: mockAttachments(), kind: 'file' })
  assert.equal(input.form, 'data-uri')
  await assert.rejects(resolveMediaInput({ filePath: file, allowedInputDirs: [], attachments: mockAttachments(), kind: 'file' }), /不在用户批准的目录内/)
})

test('魔数区分 M4A（音频）与 MP4（视频），PNG 不误判 WAV', () => {
  const m4a = Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from('ftypM4A '), Buffer.alloc(8)])
  assert.equal(sniffMediaType(m4a), 'audio/mp4')
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from('ftypisom'), Buffer.alloc(8)])
  assert.equal(sniffMediaType(mp4), 'video/mp4')
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(8)])
  assert.equal(sniffMediaType(png), 'image/png')
})

test('视频 duration/resolution/ratio 在创建任务前按模型声明本地校验', () => {
  const model = { id: 'v', modes: ['text-to-video'], durations: [5, 10], resolutions: ['720p', '1080p'], ratios: ['16:9', '9:16'] }
  assert.equal(videoInputPlan({ prompt: '猫', duration: 5, resolution: '720p', ratio: '16:9' }, model).mode, 'text-to-video')
  assert.throws(() => videoInputPlan({ prompt: '猫', duration: 7 }, model), /不支持时长 7/)
  assert.throws(() => videoInputPlan({ prompt: '猫', resolution: '4k' }, model), /不支持分辨率/)
  assert.throws(() => videoInputPlan({ prompt: '猫', ratio: '1:1' }, model), /不支持宽高比/)
})
