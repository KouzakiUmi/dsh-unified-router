// 本地浏览器转接服务器：系统浏览器打开 http://127.0.0.1:<port>，
// 画面由无头 Chrome 截图推送，触摸/键盘输入转发回 CDP。全程回环。
import { createServer } from 'node:http'
import { WebSocketServer } from 'ws'
import { createRelaySession } from './browser-relay.js'
import { attachRelay } from './relay-manager.js'

const PAGE_HTML = `<!DOCTYPE html>
<html><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<title>登录</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
html,body{width:100%;height:100%;background:#111;overflow-x:hidden}
#wrap{width:100%;overflow-y:auto;-webkit-overflow-scrolling:touch;padding-bottom:60px}
#frame{width:100%;display:block;touch-action:none;cursor:pointer;-webkit-user-select:none;user-select:none}
#bar{position:fixed;bottom:0;left:0;right:0;display:flex;gap:6px;padding:8px;background:rgba(0,0,0,.9);z-index:10}
#bar input{flex:1;padding:10px;border-radius:6px;border:1px solid #555;background:#222;color:#fff;font-size:16px}
#bar button{padding:10px 14px;border-radius:6px;border:none;background:#4a9eff;color:#fff;font-size:15px;white-space:nowrap}
#status{position:fixed;top:0;left:0;right:0;padding:5px 10px;background:rgba(0,0,0,.75);color:#aaa;font:11px system-ui;z-index:10;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
</style>
</head><body>
<div id="status">连接中…</div>
<div id="wrap"><canvas id="frame"></canvas></div>
<div id="bar">
<input id="txt" type="text" placeholder="先点画面中的输入框，再在此打字" enterkeyhint="send">
<button id="send">发送</button>
<button id="enter">⏎</button>
</div>
<script>
(function(){
var cv=document.getElementById('frame'),ctx=cv.getContext('2d'),st=document.getElementById('status'),
    txt=document.getElementById('txt'),ws=null,W=390,H=844,down=false,moved=false;
cv.width=W;cv.height=H;
function connect(){
  ws=new WebSocket('ws://'+location.host+'/ws');
  ws.binaryType='arraybuffer';
  ws.onopen=function(){st.textContent='已连接，直接在画面上点击/拖动'};
  ws.onclose=function(){st.textContent='断开，重连中…';setTimeout(connect,1200)};
  ws.onmessage=function(e){
    if(typeof e.data==='string'){
      try{var m=JSON.parse(e.data);if(m.url)st.textContent=m.url;if(m.w){W=m.w;cv.width=W}if(m.h){H=m.h;cv.height=H}}catch(_){}
    }else{
      var blob=new Blob([e.data],{type:'image/jpeg'});
      var url=URL.createObjectURL(blob);
      var im=new Image();
      im.onload=function(){ctx.drawImage(im,0,0,W,H);URL.revokeObjectURL(url)};
      im.src=url;
    }
  };
}
function pos(e){
  var r=cv.getBoundingClientRect();
  var cx=e.clientX-r.left, cy=e.clientY-r.top;
  return{x:Math.round(cx/r.width*W), y:Math.round(cy/r.height*H)};
}
function send(o){if(ws&&ws.readyState===1)ws.send(JSON.stringify(o))}
cv.addEventListener('pointerdown',function(e){
  e.preventDefault();cv.setPointerCapture(e.pointerId);
  down=true;moved=false;var p=pos(e);
  send({type:'mousePressed',x:p.x,y:p.y});
});
cv.addEventListener('pointermove',function(e){
  if(!down)return;e.preventDefault();moved=true;var p=pos(e);
  send({type:'mouseMoved',x:p.x,y:p.y});
});
cv.addEventListener('pointerup',function(e){
  if(!down)return;down=false;e.preventDefault();var p=pos(e);
  send({type:'mouseReleased',x:p.x,y:p.y});
});
cv.addEventListener('wheel',function(e){
  e.preventDefault();var p=pos(e);
  send({type:'scroll',x:p.x,y:p.y,deltaY:e.deltaY});
},{passive:false});
document.getElementById('send').onclick=function(){
  var v=txt.value;if(!v)return;send({type:'insertText',text:v});txt.value='';txt.focus();
};
document.getElementById('enter').onclick=function(){send({type:'key',key:'Enter'})};
txt.addEventListener('keydown',function(e){
  if(e.key==='Enter'){e.preventDefault();var v=txt.value;if(v){send({type:'insertText',text:v});txt.value='';}}
});
connect();
})();
</script>
</body></html>`

/**
 * 启动转接服务器。返回 { port, url, dispose }。
 * 系统浏览器打开 url 即可操作；插件侧通过 session.getCookies 收割登录态。
 */
export async function startRelayServer({ url, signal, fetchImpl = globalThis.fetch, timeoutMs = 5 * 60_000, observeResponses, userAgent, hideAutomation }) {
  const session = await createRelaySession({ url, signal, fetchImpl, timeoutMs, observeResponses, userAgent, hideAutomation })
  // 登记到全局转接管理器：系统浏览器全屏打开转接页，同时设置页也能镜像画面。
  const detach = attachRelay(session, url)
  const clients = new Set()
  let frameTimer = null
  let disposed = false

  const server = createServer((req, res) => {
    if (req.url === '/' || req.url === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(PAGE_HTML)
    } else {
      res.writeHead(404); res.end()
    }
  })

  const wss = new WebSocketServer({ server, path: '/ws' })
  wss.on('connection', (ws) => {
    clients.add(ws)
    ws.on('close', () => clients.delete(ws))
    ws.on('error', () => clients.delete(ws))
    ws.on('message', (data) => {
      try {
        const event = JSON.parse(data.toString('utf8'))
        session.sendInput(event).catch(() => {})
      } catch {}
    })
    // 发送当前 URL + 立即推一帧
    ws.send(JSON.stringify({ url, w: 390, h: 844 }))
    pushFrames().catch(() => {})
  })

  // 定时截图推送
  const pushFrames = async () => {
    if (disposed || clients.size === 0) return
    const frame = await session.getFrame()
    if (!frame?.image) return
    const base64 = frame.image.split(',')[1]
    if (!base64) return
    const buf = Buffer.from(base64, 'base64')
    for (const ws of clients) {
      if (ws.readyState === ws.OPEN) { try { ws.send(buf) } catch { clients.delete(ws) } }
    }
  }
  frameTimer = setInterval(() => { pushFrames().catch(() => {}) }, 350)
  frameTimer.unref?.()

  const port = await new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })

  const dispose = () => {
    if (disposed) return
    disposed = true
    detach()
    clearInterval(frameTimer)
    for (const ws of clients) { try { ws.close() } catch {} }
    clients.clear()
    wss.close()
    server.close()
    session.dispose()
  }
  signal?.addEventListener('abort', dispose, { once: true })

  return { port, url: `http://127.0.0.1:${port}`, session, dispose }
}
