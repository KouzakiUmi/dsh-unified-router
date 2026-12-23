// 本机转接页：系统浏览器打开 http://127.0.0.1:<port>，画面由本机无头浏览器推流，
// 触摸/键盘输入转发回 CDP。全程回环，只用 node 内置 http，不依赖 ws 之类的可选包
// （发布包排除带 ws 依赖的 browser-relay-server.js，这里必须是自足的）。
import { createServer } from 'node:http'
import { createRelaySession } from './browser-relay.js'

const pageHtml = (title, width, height) => `<!DOCTYPE html>
<html lang="zh-cn"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
html,body{width:100%;height:100%;background:#111;overflow-x:hidden}
#status{position:fixed;top:0;left:0;right:0;padding:6px 10px;background:rgba(0,0,0,.8);color:#9ab;font:12px system-ui;z-index:10;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#wrap{margin-top:28px;padding-bottom:64px}
/* 用 canvas 而不是 img：Android Chrome 会接管 img 的触摸手势（长按预览/拖拽图片），
   点击与滑块拖动会被吞掉。canvas 不触发图片手势，事件才能到页面。 */
#frame{width:100%;display:block;touch-action:none;cursor:pointer;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none}
#bar{position:fixed;bottom:0;left:0;right:0;display:flex;gap:6px;padding:8px;background:rgba(0,0,0,.92);z-index:10}
#bar input{flex:1;min-width:0;padding:10px;border-radius:6px;border:1px solid #555;background:#222;color:#fff;font-size:16px}
#bar button{padding:10px 14px;border-radius:6px;border:none;background:#4a9eff;color:#fff;font-size:15px}
</style></head><body>
<div id="status">连接中…</div>
<div id="wrap"><canvas id="frame"></canvas></div>
<div id="bar">
  <input id="txt" type="text" placeholder="先点画面里的输入框，再在此打字" enterkeyhint="send">
  <button id="send">发送</button>
  <button id="zoom" type="button">放大</button>
</div>
<script>
(function(){
  var cv=document.getElementById('frame'),ctx=cv.getContext('2d'),st=document.getElementById('status'),
      txt=document.getElementById('txt'),zoom=document.getElementById('zoom'),W=${width},H=${height},
      down=false,moved=false,zoomed=false,ended=false;
  cv.width=W;cv.height=H;
  function post(path,body){return fetch(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}).catch(function(){})}
  function pos(e){
    var r=cv.getBoundingClientRect();
    return {x:Math.round((e.clientX-r.left)/r.width*W), y:Math.round((e.clientY-r.top)/r.height*H)};
  }
  function load(){
    if(ended)return;
    fetch('/frame?t='+Date.now()).then(function(r){
      if(r.status===410){ended=true;st.textContent='登录会话已结束，请回到设置页';throw new Error('ended')}
      if(!r.ok) throw new Error('no frame');
      return r.blob();
    }).then(function(b){
      var u=URL.createObjectURL(b), im=new Image();
      im.onload=function(){ctx.drawImage(im,0,0,W,H);URL.revokeObjectURL(u);st.textContent=zoomed?'已放大：拖动可平移，点击暂停':'已连接，直接在画面上操作'};
      im.src=u;
    }).catch(function(){if(!ended)st.textContent='连接中断，重试中…'});
  }
  load(); setInterval(load,400);
  cv.addEventListener('pointerdown',function(e){if(zoomed)return;e.preventDefault();try{cv.setPointerCapture(e.pointerId)}catch(_){}down=true;moved=false;var p=pos(e);post('/input',{type:'mousePressed',x:p.x,y:p.y})});
  cv.addEventListener('pointermove',function(e){if(zoomed||!down)return;e.preventDefault();moved=true;var p=pos(e);post('/input',{type:'mouseMoved',x:p.x,y:p.y})});
  cv.addEventListener('pointerup',function(e){if(zoomed||!down)return;down=false;e.preventDefault();var p=pos(e);post('/input',{type:'mouseReleased',x:p.x,y:p.y})});
  cv.addEventListener('wheel',function(e){if(zoomed)return;e.preventDefault();var p=pos(e);post('/input',{type:'scroll',x:p.x,y:p.y,deltaY:e.deltaY})},{passive:false});
  zoom.onclick=function(){
    zoomed=!zoomed;down=false;
    cv.style.width=zoomed?'200%':'100%';
    cv.style.touchAction=zoomed?'pan-x pan-y':'none';
    document.documentElement.style.overflowX=zoomed?'auto':'hidden';
    document.body.style.overflowX=zoomed?'auto':'hidden';
    zoom.textContent=zoomed?'缩小':'放大';
    st.textContent=zoomed?'已放大：拖动可平移，点击暂停':'已连接，直接在画面上操作';
    if(!zoomed){window.scrollTo(0,0);document.documentElement.scrollLeft=0;document.body.scrollLeft=0;document.body.scrollTop=0}
  };
  document.getElementById('send').onclick=function(){var v=txt.value;if(!v)return;post('/input',{type:'insertText',text:v});txt.value='';txt.focus()};
  txt.addEventListener('keydown',function(e){if(e.key==='Enter'){e.preventDefault();var v=txt.value;if(v){post('/input',{type:'insertText',text:v});txt.value=''}}});
})();
</script></body></html>`

/**
 * 启动转接页。返回 `{ port, url, session, dispose }`。
 * `observeResponses` 透传给 CDP 会话（登录回执收割）。
 */
export async function startRelayPage({ url, signal, fetchImpl = globalThis.fetch, timeoutMs = 10 * 60_000, observeResponses, userAgent, hideAutomation, extraArgs, extraEnv, profileDir, viewport, title = 'QuWork 登录', sessionFactory = createRelaySession }) {
  const session = await sessionFactory({ url, signal, fetchImpl, timeoutMs, observeResponses, userAgent, hideAutomation, extraArgs, extraEnv, profileDir, ...(viewport ? { viewport } : {}) })
  // 转接页画布必须与浏览器视口同尺寸：旧实现写死 390×844，视口一变
  // （桌面工作台 1280×800）所有坐标都映射错位，点哪都点不中。
  const frameWidth = viewport?.width ?? 390
  const frameHeight = viewport?.height ?? 844
  // 所有权由调用方在启动前预留，页面不接管别的登录。
  let disposed = false
  let latest = null
  let fetching = false

  const refresh = async () => {
    if (disposed || fetching) return latest
    if (session.closed === true) { latest = null; return null }
    fetching = true
    try {
      const frame = await session.getFrame()
      if (frame?.image) latest = { image: frame.image, at: Date.now() }
      else if (session.closed === true) latest = null
    } catch { /* 单帧失败不影响下一轮 */ }
    finally { fetching = false }
    return latest
  }

  const readBody = req => new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', chunk => {
      size += chunk.length
      if (size > 8192) { reject(new Error('too large')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })

  const server = createServer((req, res) => {
    if (disposed) { res.writeHead(503); res.end(); return }
    const port = server.address()?.port
    if (req.headers.host !== `127.0.0.1:${port}` && req.headers.host !== `localhost:${port}`) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }); res.end('请求来源无效'); return
    }
    if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(pageHtml(String(title).replace(/[<>&"]/g, ''), frameWidth, frameHeight))
      return
    }
    if (req.method === 'GET' && req.url.startsWith('/frame')) {
      if (session.closed === true) { res.writeHead(410, { 'cache-control': 'no-store' }); res.end(); return }
      refresh().then(frame => {
        const base64 = frame?.image?.split(',')[1]
        if (!base64) { res.writeHead(204); res.end(); return }
        const buf = Buffer.from(base64, 'base64')
        res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': buf.length, 'cache-control': 'no-store' })
        res.end(buf)
      }).catch(() => { res.writeHead(500); res.end() })
      return
    }
    if (req.method === 'POST' && req.url === '/input') {
      if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers['content-type'] ?? ''))) {
        res.writeHead(415, { 'content-type': 'text/plain; charset=utf-8' }); res.end('请求格式无效'); return
      }
      readBody(req).then(text => {
        let event
        try { event = JSON.parse(text) } catch { res.writeHead(400); res.end(); return }
        session.sendInput(event).then(ok => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(ok)) })
          .catch(() => { res.writeHead(200); res.end('{"ok":false}') })
      }).catch(() => { res.writeHead(413); res.end() })
      return
    }
    res.writeHead(404); res.end()
  })
  server.on('clientError', (_err, socket) => { try { socket.destroy() } catch {} })

  const dispose = () => {
    if (disposed) return
    disposed = true
    signal?.removeEventListener('abort', dispose)
    try { server.close() } catch {}
    session.dispose()
  }
  signal?.addEventListener('abort', dispose, { once: true })

  try {
    signal?.throwIfAborted()
    const port = await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.once('close', () => reject(new Error('请求已结束')))
      server.listen(0, '127.0.0.1', () => {
        if (disposed) { server.close(); reject(new Error('请求已结束')); return }
        resolve(server.address().port)
      })
    })
    signal?.throwIfAborted()
    return { port, url: `http://127.0.0.1:${port}`, session, dispose }
  } catch (error) { dispose(); throw error }
}
