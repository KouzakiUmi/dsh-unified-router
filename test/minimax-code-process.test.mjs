import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { runMiniMaxProcess } from '../lib/managed-providers/minimax-code-process.js'
import { MODEL_EVENT_BYTES, MODEL_FAILURES } from '../lib/managed-providers/minimax-code-worker.js'
import { miniMaxCliEnvironment } from '../lib/managed-providers/minimax-code-profile.js'

// A real separate Node and real OS pipes, but no official CLI, auth files, production hosts, or
// network. The spawn seam substitutes only this local synthetic model, not the protocol code.
const workerUrl = new URL('../lib/managed-providers/minimax-code-worker.js', import.meta.url)
const workerPath = fileURLToPath(workerUrl)
const account = 'fixture-account', marker = 'this-is-private-fixture-content'
const tool = { type: 'tool', id: 'call-1', name: 'fixture_sum', arguments: { a: 5 } }
const usage = { input: 3, output: 2, cacheRead: 1, cacheWrite: 0 }
const done = { type: 'done', reason: 'stop' }
const toolDone = { type: 'done', reason: 'toolUse', usage }
const code = key => ({ code: `MINIMAX_PROCESS_${key}` })
const scripts = `import {Socket} from 'node:net'; import {readdir,mkdtemp,writeFile} from 'node:fs/promises';import {join} from 'node:path';
  import {runMiniMaxWorker,modelLines} from ${JSON.stringify(workerUrl.href)};
  const port=new Socket({fd:3,readable:false,writable:true}); port.on('error',()=>process.exit(1));
  const write=value=>new Promise((resolve,reject)=>port.write(typeof value==='string'?value:JSON.stringify(value)+'\\n',e=>e?reject(e):resolve()));
  const emit=(type,other={})=>write({type,...other}); const stdin=process.stdin; const idle=()=>new Promise(()=>{});`

async function fixture(t, body, { raw = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'router-model-process-test-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const dataDir = join(root, 'data'), workspaceDir = join(root, 'workspace'), userDir = join(root, 'user'), tempDir = join(root, 'tmp')
  await Promise.all([dataDir, workspaceDir, userDir, tempDir].map(path => mkdir(path, { mode: 0o700 })))
  const cli = { version: '0.8.2', executable: process.execPath, args: [join(root, '@minimax-ai', 'code', 'cli.js')] }
  const profile = { owned: true, accountId: account, region: 'cn', dataDir, workspaceDir, cli,
    env: { ...miniMaxCliEnvironment({ dataDir, userDir, tempDir }, cli), ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--invalid-fixture', PRIVATE_FAKE: marker } }
  const file = join(root, 'model-fixture.mjs')
  const modelMain = `try { await runMiniMaxWorker({input:stdin,output:port,runModel:async input=>{${body}\n}});
    await new Promise(ok=>port.end(ok)); process.exit(0); } catch { port.destroy();process.exit(1); }`
  await writeFile(file, scripts + (raw ? body : modelMain), { mode: 0o600 })
  const handle = { entry: { id: account, uid: 'synthetic-subject' }, isRouteCurrent: async () => true }
  const calls = [], events = [], spawned = Promise.withResolvers()
  const spySpawn = (node, args, options) => {
    const child = spawn(node, [file], options)
    const call = { node, args, options, child, closed: false }
    calls.push(call); spawned.resolve(call)
    child.once('close', () => { call.closed = true })
    return child
  }
  const deps = { spawn: spySpawn, prepareProfile: async () => profile, onEvent: event => { events.push(event) }, timeoutMs: 10_000, tempRoot: tempDir }
  const context = { systemPrompt: 'fixture system', messages: [{ role: 'user', content: marker, timestamp: 1 }],
    tools: [{ name: tool.name, description: 'fixture schema', parameters: { type: 'object', properties: { a: { type: 'number' } } } }] }
  const payload = { modelId: 'MiniMax-M3.1-Flash', contextWindow: 512_000, maxTokens: 64, context }
  return { root, tempDir, profile, handle, calls, events, spawned: spawned.promise, payload, deps,
    run: (options = {}, request = payload) => runMiniMaxProcess(handle, request, { ...deps, ...options }) }
}

test('合成纯模型走真实四管道；仅 stdin 含内容，去除宿主环境、stdout/stderr，正式工具在 close 后提交', async t => {
  const f = await fixture(t, `
    const {authorize,onEvent,modelId,contextWindow,maxTokens,context,workspaceDir}=input;
    if (process.env.NODE_OPTIONS||process.env.ELECTRON_RUN_AS_NODE||process.env.PRIVATE_FAKE||
        String(process.argv).includes('${marker}') || (await readdir(workspaceDir)).length || workspaceDir!==process.cwd() ||
        modelId!=='MiniMax-M4'||contextWindow!==1000000||maxTokens!==64||context.messages[0].content!=='${marker}') throw Error();
    if (await authorize() !== true) throw Error('explicit gate failed');
    console.log(JSON.stringify({type:'text',delta:'not-public'}));console.error('${marker}');
    await onEvent({type:'text',delta:'你\\n好'});await onEvent({type:'thinking',delta:'idea'});
    await onEvent(${JSON.stringify(tool)});await onEvent({type:'text',delta:'last'});await onEvent(${JSON.stringify(toolDone)});`)
  let prepared = 0
  const request = { ...f.payload, modelId: 'MiniMax-M4', contextWindow: 1_000_000 }
  const running = f.run({ prepareProfile: async () => { prepared++; return f.profile }, onEvent: async event => {
    if (event.type === 'tool' || event.type === 'done') assert.equal(f.calls[0].closed, true)
    await delay(1); f.events.push(event)
  } }, request)
  request.context.messages[0].content = 'later change cannot redirect the private request'
  await running
  assert.equal(prepared, 2)
  assert.deepEqual(f.events, [{ type: 'text', delta: '你\n好' }, { type: 'thinking', delta: 'idea' }, tool, { type: 'text', delta: 'last' }, toolDone])
  assert.equal(f.calls.length, 1)
  const [{ node, args, options }] = f.calls
  assert.equal(node, process.execPath); assert.deepEqual(args, [workerPath]); assert.equal(options.shell, false)
  assert.deepEqual(options.stdio, ['pipe', 'ignore', 'ignore', 'pipe']); assert.equal(dirname(options.cwd), f.tempDir)
  for (const key of ['TMPDIR', 'TEMP', 'TMP', 'XDG_CACHE_HOME']) assert.equal(options.env[key], options.cwd)
  assert.equal(options.env.NODE_OPTIONS, undefined); assert.equal(options.env.ELECTRON_RUN_AS_NODE, undefined)
  assert.equal(JSON.stringify(options.env).includes(marker), false); assert.deepEqual(await readdir(f.tempDir), [])
})

test('实际 worker 文件以无网合成 sibling 模型启动并退出；未报告用量不伪造', async t => {
  const f = await fixture(t, '')
  // Import the exact worker file under its real argv/main test; only replace its runtime dependency
  // with a deterministic fixture. No installed @minimax-ai package or real profile is loaded.
  const run = join(f.root, 'model-production-entry.mjs')
  const source = (await readFile(workerPath, 'utf8'))
    .replace("'./minimax-code-models.js'", JSON.stringify(new URL('./minimax-code-models.js', workerUrl).href))
    .replace("'./minimax-code-runtime.js'", JSON.stringify(pathToFileURL(join(f.root, 'model.mjs')).href))
  await writeFile(run, source)
  await writeFile(join(f.root, 'model.mjs'), `export async function runMiniMaxModel({authorize,onEvent}) {
    await authorize();await onEvent({type:'text',delta:'ok'});await onEvent({type:'done',reason:'length'}); }`)
  await f.run({ spawn: (node, args, opts) => { assert.deepEqual(args, [workerPath]); return spawn(node, [run], opts) } })
  assert.deepEqual(f.events, [{ type: 'text', delta: 'ok' }, { type: 'done', reason: 'length' }])
})

test('SQLite 的 db/WAL/shm 句柄保持到退出，父进程在真实 close 后回收整棵临时目录', async t => {
  const f = await fixture(t, `
    const {DatabaseSync}=await import('node:sqlite');
    const scratch=await mkdtemp(join(process.env.TMPDIR,'sqlite-running-'));
    const db=globalThis.fixtureActiveDb=new DatabaseSync(join(scratch,'fixture.db'));
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE evidence (id INTEGER); INSERT INTO evidence VALUES (1)');
    const files=await readdir(scratch);
    if(!['fixture.db','fixture.db-wal','fixture.db-shm'].every(name=>files.includes(name))) throw Error();
    if(await input.authorize() !== true) throw Error();
    await input.onEvent({type:'text',delta:'valid'});await input.onEvent(${JSON.stringify(done)});
    // Deliberately leave db open until process exit, like the native runtime on Windows.`)
  await f.run({ onEvent: event => { if (event.type === 'done') assert.equal(f.calls[0].closed, true); f.events.push(event) } })
  assert.deepEqual(f.events, [{ type: 'text', delta: 'valid' }, done]); assert.deepEqual(await readdir(f.tempDir), [])
})

test('深层账号目录不再成为 SQLite 备份根：生产默认走系统短独占 temp，业务不能选根', async t => {
  const f = await fixture(t, `
    const {DatabaseSync,backup}=await import('node:sqlite'); const {mkdir}=await import('node:fs/promises');
    const dir=join(input.workspaceDir,'d','v2','sqlite','backups');await mkdir(dir,{recursive:true});
    const db=new DatabaseSync(':memory:');db.exec('CREATE TABLE t (id INTEGER)');
    const filename='runtime-state-before-v2-migration-1900000000000-8df2f548-ad64-4ad6-8bb3-b20ec02253b9.sqlite';
    try {await backup(db,join(dir,filename))} finally {db.close()}
    if(await input.authorize()!==true) throw Error();await input.onEvent(${JSON.stringify(done)});`)
  const deep = join(f.tempDir, 'profile-state'.repeat(5), 'unified-router-account'.repeat(2), 'a'.repeat(32), 'tmp')
  await mkdir(deep, { recursive: true, mode: 0o700 })
  const env = f.profile.env
  env.TMPDIR = env.TEMP = env.TMP = env.XDG_CACHE_HOME = deep
  await assert.rejects(f.run({}, { ...f.payload, tempRoot: deep }), code('INVALID'))
  await f.run({ tempRoot: undefined }) // Production default, never the account's private TEMP.
  assert.equal(dirname(f.calls[0].options.cwd), await realpath(tmpdir()))
  assert.deepEqual(await readdir(deep), []); assert.deepEqual(f.events, [done])
  if (process.platform === 'win32') {
    await assert.rejects(f.run({ tempRoot: deep }), code('SETUP')); assert.equal(f.calls.length, 1)
    assert.deepEqual(await readdir(deep), [])
  }
})

test('默认进程入口真实加载纯模型运行层；不存在的固定包在网络或授权前明确报 SETUP', async t => {
  const f = await fixture(t, '') // cliEntry is under mkdtemp and does not exist.
  let prepared = 0
  await assert.rejects(runMiniMaxProcess(f.handle, f.payload, {
    prepareProfile: async () => { prepared++; return f.profile }, onEvent: e => f.events.push(e), timeoutMs: 5000,
  }), code('SETUP'))
  assert.equal(prepared, 1); assert.deepEqual(f.events, []); assert.deepEqual(await readdir(f.tempDir), [])
})

test('只有纯运行层的固定枚举跨越管道，不从状态码或错误文案猜测配额，不转发原文', async t => {
  const f = await fixture(t, `
    const code=input.context.fixtureCode;
    if(code.includes('QUOTA')) await input.authorize();
    console.error('${marker}'); throw Object.assign(Error('HTTP 403 401 429 insufficient quota ${marker}'),{code});`)
  for (const key of MODEL_FAILURES) {
    f.payload.context.fixtureCode = 'MINIMAX_RUNTIME_' + key
    await assert.rejects(f.run(), err => err.code === 'MINIMAX_PROCESS_' + key && !err.message.includes(marker) && !err.stack)
    assert.equal(f.calls.at(-1).closed, true)
  }
  f.payload.context.fixtureCode = 'HTTP_429'
  await assert.rejects(f.run(), code('FAILED')); assert.deepEqual(f.events, [])
})

test('出站前再次确认 route 与账号绑定；拒后没有 go，不泄露原始错误', async t => {
  const f = await fixture(t, `await input.authorize(); await input.onEvent({type:'text',delta:'must not run'}); await input.onEvent(${JSON.stringify(done)});`)
  for (const mode of ['disabled', 'rebound', 'directory', 'identity', 'exception']) {
    let calls = 0, current = true
    f.handle.entry.uid = 'synthetic-subject'; f.handle.isRouteCurrent = async () => current
    await assert.rejects(f.run({ prepareProfile: async () => {
      if (++calls === 1) return f.profile
      if (mode === 'disabled') current = false
      if (mode === 'rebound') f.handle.entry.uid = 'other-subject'
      if (mode === 'directory') return { ...f.profile, workspaceDir: join(f.root, 'elsewhere') }
      if (mode === 'identity') return { ...f.profile, accountId: 'different' }
      if (mode === 'exception') throw Error(marker)
      return f.profile
    } }), code('ROUTE'))
    assert.equal(calls, 2); assert.equal(f.calls.at(-1).closed, true); assert.deepEqual(f.events, [])
  }
  assert.deepEqual(await readdir(f.tempDir), [])
})

test('初始路由、profile、模型和档位不合规不启动；未知额外字段不能选择进程或路径', async t => {
  const f = await fixture(t, '')
  for (const patch of [{ modelId: 'MiniMax-M3' }, { modelId: 'MiniMax-M4', contextWindow: 512_000 }, { contextWindow: 1_048_576 },
    { maxTokens: 0 }, { maxTokens: 512_001 }, { context: null }, { cliEntry: 'untrusted' }, { spawn: {} }, { contextWindow: undefined }]) {
    await assert.rejects(f.run({}, { ...f.payload, ...patch }), code('INVALID'))
  }
  for (const p of [{ ...f.profile, owned: false }, { ...f.profile, region: 'global' }, { ...f.profile, env: process.env }]) {
    await assert.rejects(f.run({ prepareProfile: async () => p }), code('ROUTE'))
  }
  for (const bad of [{ ...f.profile.cli, version: '0.8.3' }, { ...f.profile.cli, args: ['exec'] }]) {
    await assert.rejects(f.run({ prepareProfile: async () => ({ ...f.profile, cli: bad }) }), code('SETUP'))
  }
  f.handle.isRouteCurrent = async () => false
  await assert.rejects(f.run(), code('ROUTE')); assert.equal(f.calls.length, 0)
})

test('协议 out-of-order / 截断 / 未声明工具 / 退出错误不被误认为成功', async t => {
  const samples = [
    `await emit('done',{reason:'stop'});`,
    `await emit('ready'); await emit('ready');`,
    `await emit('ready'); await emit('text',{delta:'x',extra:'private'});`,
    `await emit('ready'); await write('not-json\\n');`,
    `await emit('ready'); await new Promise(ok=>port.write(Buffer.from([255,10]),ok));`,
    `await emit('ready'); await write('x'.repeat(${MODEL_EVENT_BYTES}+1));`,
    `await emit('ready'); await write('{"type":"done"');`,
    `await emit('ready'); await emit('tool',{id:'x',name:'undeclared',arguments:{}});`,
    `await emit('ready'); await write(${JSON.stringify(tool)});await write(${JSON.stringify(tool)});`,
    `await emit('ready'); await write(${JSON.stringify(tool)});await write(${JSON.stringify(done)});`,
    `await emit('ready'); await emit('done',{reason:'toolUse'});`,
    `await emit('ready'); await emit('done',{reason:'stop',usage:{input:-1,output:2,cacheRead:0,cacheWrite:0}});`,
    `await emit('ready'); await write(${JSON.stringify(done)}); await emit('text',{delta:'post-done'});`,
    `await emit('ready'); await write(${JSON.stringify(tool)}); await write(${JSON.stringify(toolDone)});process.exitCode=7;`,
  ]
  for (const source of samples) {
    const f = await fixture(t, `const lines=modelLines(stdin,35000000,35000100); await lines.next();
      ${source.replace("await emit('ready');", "await emit('ready'); await lines.next();")} stdin.destroy(); await new Promise(ok=>port.end(ok));`, { raw: true })
    await assert.rejects(f.run(), code('FAILED'))
    assert.ok(f.events.every(e => e.type === 'text')); assert.equal(f.calls[0].closed, true)
  }
})

test('大于限制的请求不启动；分片 UTF-8 和换行只还原一个完整事件', async t => {
  const f = await fixture(t, `const lines=modelLines(stdin,35000000,35000100);await lines.next();await emit('ready');await lines.next();
    const text=Buffer.from(JSON.stringify({type:'text',delta:'文\\n字'})+'\\n');
    for (const b of text) await new Promise(ok=>port.write(Buffer.from([b]),ok));
    await write(${JSON.stringify(done)});stdin.destroy();await new Promise(ok=>port.end(ok));`, { raw: true })
  await assert.rejects(f.run({}, { ...f.payload, context: { messages: [{ content: '中'.repeat(12 * 1024 * 1024) }] } }), code('INVALID'))
  assert.equal(f.calls.length, 0)
  await f.run(); assert.deepEqual(f.events, [{ type: 'text', delta: '文\n字' }, done])
})

test('发送前/流中取消、消费回调拒绝、超时均实际杀进程并等 close；不重试', async t => {
  const f = await fixture(t, `if (await input.authorize() !== true) throw Error();
    const scratch=await mkdtemp(join(process.env.TMPDIR,'runtime-scratch-'));await writeFile(join(scratch,'fixture'),'must not survive SIGKILL');
    await input.onEvent({type:'text',delta:'started'});await idle();`)
  await assert.rejects(f.run({ signal: AbortSignal.abort(Error(marker)) }), { name: 'AbortError' }); assert.equal(f.calls.length, 0)
  const early = new AbortController(), ready = Promise.withResolvers()
  let prepares = 0
  const beforeGo = f.run({ signal: early.signal, prepareProfile: () => {
    if (++prepares === 1) return f.profile
    ready.resolve(); return new Promise(() => {})
  } })
  await ready.promise; early.abort(marker)
  await assert.rejects(beforeGo, code('ABORTED')); assert.equal(f.calls.at(-1).closed, true); assert.deepEqual(f.events, [])
  const controller = new AbortController()
  await assert.rejects(f.run({ signal: controller.signal, onEvent: () => { controller.abort(marker); return new Promise(() => {}) } }), code('ABORTED'))
  assert.equal(f.calls.at(-1).closed, true)
  await assert.rejects(f.run({ onEvent: () => { throw Error(marker) } }), e => e.code === 'MINIMAX_PROCESS_FAILED' && !e.message.includes(marker))
  await assert.rejects(f.run({ timeoutMs: 100 }), code('TIMEOUT'))
  assert.equal(f.calls.length, 4); assert.ok(f.calls.every(c => c.closed && (c.child.exitCode !== null || c.child.signalCode !== null)))
  assert.deepEqual(await readdir(f.tempDir), [])
})

test('父 stdin 意外关闭：真实 worker 就算模型完全忽略 signal 也会退出', async t => {
  const f = await fixture(t, '')
  const entry = join(f.root, 'worker-main.mjs'), runtime = join(f.root, 'permanently-blocked.mjs')
  await writeFile(runtime, `export async function runMiniMaxModel({authorize,onEvent}) {
    await authorize();await onEvent({type:'text',delta:'started'});setInterval(()=>{},1000);await new Promise(()=>{}); }`)
  await writeFile(entry, (await readFile(workerPath, 'utf8'))
    .replace("'./minimax-code-models.js'", JSON.stringify(new URL('./minimax-code-models.js', workerUrl).href))
    .replace("'./minimax-code-runtime.js'", JSON.stringify(pathToFileURL(runtime).href)))
  let child, closed = false
  await assert.rejects(f.run({ spawn(node, _args, opts) {
    child = spawn(node, [entry], opts); child.once('close', () => { closed = true }); return child
  }, timeoutMs: 5000, onEvent: e => { f.events.push(e); child.stdin.end() } }), code('FAILED'))
  assert.equal(closed, true); assert.notEqual(child.exitCode, 0); assert.deepEqual(f.events, [{ type: 'text', delta: 'started' }])
})

test('spawn 报错后仍然等待 child close；有完成帧但 pipe 未关闭不能提前成功', async t => {
  const f = await fixture(t, `const lines=modelLines(stdin,35000000,35000100);await lines.next();await emit('ready');await lines.next();
    await write(${JSON.stringify(done)});setInterval(()=>{},1000);await idle();`, { raw: true })
  let exited = false
  const missing = (_command, args, options) => {
    const child = spawn(join(f.root, 'node-does-not-exist'), args, options); child.once('close', () => { exited = true }); return child
  }
  await assert.rejects(f.run({ spawn: missing }), code('FAILED')); assert.equal(exited, true)
  await assert.rejects(f.run({ timeoutMs: 300 }), code('TIMEOUT')); assert.equal(f.calls.at(-1).closed, true)
  assert.deepEqual(f.events, []); assert.deepEqual(await readdir(f.tempDir), [])
})

test('并发有硬上限；关闭账号生命周期后回收每个私有 cwd', async t => {
  const f = await fixture(t, `await input.authorize(); await input.onEvent({type:'text',delta:'ready'});await idle();`)
  const lifetime = new AbortController(), all = Promise.withResolvers()
  f.handle.signal = lifetime.signal
  let n = 0
  const runs = Array.from({ length: 4 }, () => f.run({ onEvent: () => { if (++n === 4) all.resolve() } }))
  const finished = Promise.allSettled(runs)
  try {
    await assert.rejects(f.run(), code('BUSY')); await all.promise
    assert.equal(new Set(f.calls.map(c => c.options.cwd)).size, 4)
  } finally { lifetime.abort() }
  const results = await finished; assert.ok(results.every(r => r.status === 'rejected' && r.reason.name === 'AbortError'))
  assert.ok(f.calls.every(c => c.closed)); assert.deepEqual(await readdir(f.tempDir), [])
})
