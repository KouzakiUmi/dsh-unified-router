// vendor/channel-pack/src/loomy-wechat-login.ts
import { createServer } from "node:http";
import { randomUUID as randomUUID3 } from "node:crypto";

// vendor/channel-pack/src/loomy-wechat.ts
var LOOMY_WECHAT_APP_ID = "wx18d60be432287cf8";
var LOOMY_WECHAT_REDIRECT_URI = "https://loomy.xunfei.cn/oauth/wechat/callback";
var LOOMY_WECHAT_POLL_TIMEOUT_MS = 4e4;
var LOOMY_WECHAT_POLL_STATUS = Object.freeze({
  /** 408：等待扫码（常态）。 */
  waiting: "waiting",
  /** 404：已扫码，等待用户在手机上点确认。**继续轮询**。 */
  scanned: "scanned",
  /** 405：**已确认**，`wx_code` 就在这一帧。 */
  confirmed: "confirmed",
  /** 403：用户取消。 */
  cancelled: "cancelled",
  /** 402：二维码失效，需重新获取 uuid。 */
  expired: "expired",
  /** 网络/解析异常：调用方应继续轮询（瞬时不代表失败）。 */
  error: "error"
});
var WECHAT_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
var UUID_PATTERN = /^[A-Za-z0-9_\-=+/]{6,64}$/;
function buildLoomyWechatAuthUrl(state) {
  return `https://open.weixin.qq.com/connect/qrconnect?appid=${encodeURIComponent(LOOMY_WECHAT_APP_ID)}&redirect_uri=${encodeURIComponent(LOOMY_WECHAT_REDIRECT_URI)}&response_type=code&scope=snsapi_login&state=${encodeURIComponent(state)}#wechat_redirect`;
}
function extractLoomyWechatUuid(html) {
  if (typeof html !== "string" || html.length === 0) return "";
  const fromImg = html.match(/\/connect\/qrcode\/([A-Za-z0-9_\-=+/]+)/);
  if (fromImg !== null) {
    const candidate = String(fromImg[1] ?? "");
    if (UUID_PATTERN.test(candidate)) return candidate;
  }
  const fromPoll = html.match(/l\/qrconnect\?uuid=([A-Za-z0-9_\-=+/]+)/);
  if (fromPoll !== null) {
    const candidate = String(fromPoll[1] ?? "");
    if (UUID_PATTERN.test(candidate)) return candidate;
  }
  return "";
}
function buildLoomyWechatQrImageUrl(uuid) {
  return `https://open.weixin.qq.com/connect/qrcode/${encodeURIComponent(uuid)}`;
}
async function fetchLoomyWechatUuid(state, fetcher = fetch) {
  const authUrl = buildLoomyWechatAuthUrl(state);
  let response;
  try {
    response = await fetcher(authUrl, {
      headers: { "User-Agent": WECHAT_UA, Referer: "https://open.weixin.qq.com/" },
      signal: AbortSignal.timeout(3e4)
    });
  } catch (error) {
    throw new Error(`\u5FAE\u4FE1\u6388\u6743\u9875\u62C9\u53D6\u5931\u8D25\uFF1A${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) {
    throw new Error(`\u5FAE\u4FE1\u6388\u6743\u9875\u8FD4\u56DE HTTP ${response.status}`);
  }
  const html = await response.text();
  const uuid = extractLoomyWechatUuid(html);
  if (uuid.length === 0) {
    throw new Error("\u5FAE\u4FE1\u6388\u6743\u9875\u672A\u5305\u542B\u4E8C\u7EF4\u7801 uuid\uFF08\u9875\u9762\u7ED3\u6784\u53EF\u80FD\u5DF2\u53D8\u5316\uFF09");
  }
  return uuid;
}
async function fetchLoomyWechatQrImage(uuid, fetcher = fetch) {
  const url = buildLoomyWechatQrImageUrl(uuid);
  let response;
  try {
    response = await fetcher(url, {
      headers: { "User-Agent": WECHAT_UA, Referer: "https://open.weixin.qq.com/" },
      signal: AbortSignal.timeout(3e4)
    });
  } catch (error) {
    throw new Error(`\u5FAE\u4FE1\u4E8C\u7EF4\u7801\u4E0B\u8F7D\u5931\u8D25\uFF1A${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) {
    throw new Error(`\u5FAE\u4FE1\u4E8C\u7EF4\u7801\u8FD4\u56DE HTTP ${response.status}`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  const mime = detectImageMime(bytes);
  if (mime === "" || bytes.length < 200) {
    throw new Error("\u5FAE\u4FE1\u4E8C\u7EF4\u7801\u54CD\u5E94\u4E0D\u662F\u56FE\u7247\uFF08\u53EF\u80FD\u662F\u9519\u8BEF\u9875\uFF09");
  }
  return `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
}
function detectImageMime(bytes) {
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.length >= 4 && bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 71 && bytes[1] === 73 && bytes[2] === 70) return "image/gif";
  return "";
}
async function pollLoomyWechatOnce(uuid, lastErrcode, fetcher = fetch) {
  const query = `uuid=${encodeURIComponent(uuid)}` + (lastErrcode.length > 0 ? `&last=${encodeURIComponent(lastErrcode)}` : "") + `&_=${Date.now()}`;
  const url = `https://long.open.weixin.qq.com/connect/l/qrconnect?${query}`;
  let body;
  try {
    const response = await fetcher(url, {
      headers: { "User-Agent": WECHAT_UA, Referer: buildLoomyWechatAuthUrl("") },
      signal: AbortSignal.timeout(LOOMY_WECHAT_POLL_TIMEOUT_MS)
    });
    body = await response.text();
  } catch (error) {
    return {
      status: LOOMY_WECHAT_POLL_STATUS.error,
      code: "",
      errcode: error instanceof Error ? error.message : "network"
    };
  }
  const errcode = (body.match(/wx_errcode\s*=\s*(\d+)/) ?? [])[1] ?? "";
  const code = (body.match(/wx_code\s*=\s*'([^']*)'/) ?? [])[1] ?? "";
  if (errcode === "405") {
    return code.length > 0 ? { status: LOOMY_WECHAT_POLL_STATUS.confirmed, code, errcode } : { status: LOOMY_WECHAT_POLL_STATUS.scanned, code: "", errcode };
  }
  if (errcode === "404") return { status: LOOMY_WECHAT_POLL_STATUS.scanned, code: "", errcode };
  if (errcode === "403") return { status: LOOMY_WECHAT_POLL_STATUS.cancelled, code: "", errcode };
  if (errcode === "402") return { status: LOOMY_WECHAT_POLL_STATUS.expired, code: "", errcode };
  return { status: LOOMY_WECHAT_POLL_STATUS.waiting, code: "", errcode };
}

// vendor/channel-pack/src/loomy-oauth.ts
import { randomUUID as randomUUID2 } from "node:crypto";

// vendor/channel-pack/src/loomy.ts
import { createHash } from "node:crypto";
var LOOMY_API_BASE = "https://loomyad.xunfei.cn/api/v1";
var LOOMY_ACCOUNT_BASE = "https://account.xfinfr.com";
var LOOMY_OK_CODE = "000000";
var LOOMY_REQUEST_TIMEOUT_MS = 6e4;
function parseLoomyEnvelope(payload) {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return { ok: false, code: "", message: "\u54CD\u5E94\u4E0D\u662F JSON \u5BF9\u8C61", data: void 0 };
  }
  const record = payload;
  const code = typeof record.code === "string" ? record.code : "";
  const message = typeof record.desc === "string" && record.desc.length > 0 ? record.desc : typeof record.message === "string" ? record.message : "";
  if (code !== LOOMY_OK_CODE) {
    return {
      ok: false,
      code,
      message: message.length > 0 ? message : `\u4E1A\u52A1\u9519\u8BEF ${code || "(\u7F3A\u5C11 code)"}`,
      data: void 0
    };
  }
  return { ok: true, code, message, data: record.data };
}
var LOOMY_CLIENT_VERSION = "0.9.39";
var LOOMY_CLIENT_USER_AGENT = "opencode/1.14.22 ai-sdk/provider-utils/4.0.23 runtime/bun/1.3.13";
var LOOMY_CLIENT_ACCEPT = "*/*";
var LOOMY_CLIENT_ACCEPT_LANGUAGE = "zh-CN,zh;q=0.9";
var LOOMY_REQUEST_PURPOSE_CHAT = "chat.message";
function randomHex(bytes) {
  const buf = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(buf);
  let out = "";
  for (const b of buf) out += b.toString(16).padStart(2, "0");
  return out;
}
function newTraceparent() {
  return `00-${randomHex(16)}-${randomHex(8)}-01`;
}
function sessionAffinity(uid) {
  const key = String(uid ?? "").trim();
  if (key.length === 0) return "";
  const digest = createHash("sha256").update(key).digest();
  const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  let n = BigInt(`0x${digest.toString("hex")}`);
  let out = "";
  for (let i = 0; i < 20; i += 1) {
    out += alphabet[Number(n % 62n)];
    n /= 62n;
  }
  return `ses_${out}`;
}
function loomyBusinessHeaders(token) {
  return { Accept: "application/json", token };
}
function loomyChatHeaders(token, opts = {}) {
  const affinity = sessionAffinity(opts.uid);
  return {
    Accept: LOOMY_CLIENT_ACCEPT,
    "Content-Type": "application/json",
    // ⚠️ 缺 traceparent 时上游 chat/completions 会挂死到超时（客户端注释实证）。
    // 每次请求都要新生成，复用同一个等于重放。
    traceparent: newTraceparent(),
    "loomy-version": LOOMY_CLIENT_VERSION,
    "X-Loomy-Request-Purpose": LOOMY_REQUEST_PURPOSE_CHAT,
    "User-Agent": LOOMY_CLIENT_USER_AGENT,
    "Accept-Language": LOOMY_CLIENT_ACCEPT_LANGUAGE,
    ...affinity.length > 0 ? { "X-Session-Affinity": affinity } : {},
    Authorization: `Bearer ${token}`,
    token
  };
}
var LOOMY_CLIENT_BODY_COMMENT = "\u53CC\u5199\u7EA6\u675F\uFF1A\u4E0B\u65B9 prompt \u5B57\u9762\u5FC5\u987B\u4E0E src/data/builtin-souls.js \u7684 BUILTIN_SOULS[id=loomy].prompt \u5B8C\u5168\u4E00\u81F4\u3002\u672C\u6587\u4EF6\u662F bootstrap fallback\uFF0C\u8FD0\u884C\u65F6\u4EE5 BUILTIN_SOULS \u6CE8\u5165\u4E3A\u51C6\uFF1B\u4EFB\u4F55\u4FEE\u6539\u9700\u4E24\u5904\u540C\u6B65\u3002";

// vendor/channel-pack/src/loomy-sign.ts
import { createHash as createHash2, createHmac, randomUUID } from "node:crypto";
function loomyContentMd5(body) {
  if (body.length === 0) return "";
  return createHash2("md5").update(body, "utf8").digest("base64");
}
function escapeRfc3986(value) {
  return encodeURIComponent(value).replace(/!/g, "%21").replace(/'/g, "%27").replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/\*/g, "%2A");
}
function buildEscapedPath(rawPath) {
  let clean = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  if (clean.length > 1 && clean.endsWith("/")) clean = clean.slice(0, -1);
  return clean.split("/").map((seg) => seg.length > 0 ? escapeRfc3986(seg) : "").join("/");
}
function buildEscapedQueryString(queryParams) {
  if (queryParams === void 0) return "";
  const entries = Object.entries(queryParams);
  if (entries.length === 0) return "";
  return entries.map(([key, value]) => `${escapeRfc3986(key)}=${value === null || value === void 0 ? "" : escapeRfc3986(String(value))}`).join("&");
}
function buildLoomySigningString(options) {
  const method = options.method.toUpperCase();
  const escapedPath = buildEscapedPath(options.path);
  const escapedQuery = buildEscapedQueryString(options.queryParams);
  const body = options.body ?? "";
  const md5 = loomyContentMd5(body);
  const contentType = options.contentType ?? "";
  const signedHeaders = "";
  const canonicalizedHeaders = "";
  return [
    method,
    escapedPath,
    escapedQuery,
    md5,
    contentType,
    options.date,
    options.nonce,
    signedHeaders,
    canonicalizedHeaders
  ].join("\n");
}
function loomyAuthHeaders(options) {
  const date = (/* @__PURE__ */ new Date()).toUTCString();
  const nonce = randomUUID();
  const contentType = options.contentType ?? "application/json";
  const body = options.body ?? "";
  const stringToSign = buildLoomySigningString({ ...options, contentType, body, date, nonce });
  const signature = createHmac("sha1", options.accessKeySecret).update(stringToSign, "utf8").digest("base64");
  const headers = {
    Authorization: `account ${options.accessKeyId}:${signature}`,
    Date: date,
    Nonce: nonce,
    "Content-Type": contentType
  };
  const md5 = loomyContentMd5(body);
  if (md5.length > 0) headers["Content-MD5"] = md5;
  headers["User-Agent"] = "Loomy|Desktop|Electron|macOS";
  return headers;
}

// vendor/channel-pack/src/loomy-oauth.ts
var LOOMY_SMS_CODE_TTL_SECONDS = 300;
var LOOMY_SESSION_TTL_SECONDS = 1209600;
function buildLoomyAccountBody(product, param) {
  return {
    base: {
      appid: product.appId,
      modelid: "Web",
      version: "1.0.0",
      devid: "web",
      // ⚠️ 硬编码 macOS：客户端在 Windows 上发的也是这个值，照抄不要改。
      ua: "Loomy|Desktop|Electron|macOS",
      traceid: randomUUID2().replace(/-/g, "")
    },
    param
  };
}
async function postLoomyAccount(path, body, product, fetcher) {
  const serialized = JSON.stringify(body);
  const headers = loomyAuthHeaders({
    accessKeyId: product.accessKeyId,
    accessKeySecret: product.accessKeySecret,
    method: "POST",
    path,
    body: serialized,
    contentType: "application/json"
  });
  let response;
  try {
    response = await fetcher(`${product.accountBase}${path}`, {
      method: "POST",
      headers,
      body: serialized,
      signal: AbortSignal.timeout(LOOMY_REQUEST_TIMEOUT_MS)
    });
  } catch (error) {
    throw new Error(
      `\u8BAF\u98DE\u8D26\u53F7\u8BF7\u6C42\u5931\u8D25\uFF08${path}\uFF09\uFF1A${error instanceof Error ? error.message : String(error)}`
    );
  }
  let parsed;
  try {
    parsed = await response.json();
  } catch {
    throw new Error(`\u8BAF\u98DE\u8D26\u53F7\u54CD\u5E94\u4E0D\u662F JSON\uFF08${path}\uFF0CHTTP ${response.status}\uFF09`);
  }
  const envelope = parseLoomyEnvelope(parsed);
  if (!envelope.ok) {
    throw new Error(envelope.message.length > 0 ? envelope.message : `\u8BAF\u98DE\u8D26\u53F7\u8BF7\u6C42\u5931\u8D25\uFF08${path}\uFF09`);
  }
  return envelope.data;
}
async function sendLoomySmsCode(phone, product, fetcher = fetch) {
  const body = buildLoomyAccountBody(product, {
    ccode: "86",
    phone,
    expire: LOOMY_SMS_CODE_TTL_SECONDS
  });
  const data = await postLoomyAccount("/login/phone/sendMsgCode", body, product, fetcher);
  const msgid = typeof data?.msgid === "string" ? String(data.msgid) : "";
  if (msgid.length === 0) {
    throw new Error("\u77ED\u4FE1\u9A8C\u8BC1\u7801\u54CD\u5E94\u7F3A\u5C11 msgid");
  }
  return msgid;
}
async function loginLoomyBySmsCode(phone, code, msgid, product, fetcher = fetch) {
  const body = buildLoomyAccountBody(product, {
    ccode: "86",
    phone,
    mcode: code,
    msgid,
    expire: LOOMY_SESSION_TTL_SECONDS
  });
  const data = await postLoomyAccount("/login/phone/checkCode", body, product, fetcher);
  const record = data ?? {};
  const session = typeof record.session === "string" ? record.session : "";
  const userid = typeof record.userid === "string" ? record.userid : "";
  if (session.length === 0) throw new Error("\u767B\u5F55\u54CD\u5E94\u7F3A\u5C11 session");
  if (userid.length === 0) throw new Error("\u767B\u5F55\u54CD\u5E94\u7F3A\u5C11 userid");
  return { session, userid };
}
async function bindLoomyThirdAccount(code, product, fetcher = fetch) {
  const body = buildLoomyAccountBody(product, {
    tcode: { code },
    type: "wx"
  });
  const data = await postLoomyAccount("/login/thirdAccount/bind/auth", body, product, fetcher);
  const record = data ?? {};
  const rcode = typeof record.rcode === "string" ? record.rcode : "";
  if (rcode.length === 0) {
    throw new Error("\u5FAE\u4FE1\u6388\u6743\u54CD\u5E94\u7F3A\u5C11 rcode");
  }
  const bind = record.bind === 1 ? 1 : 0;
  return {
    bind,
    rcode,
    ...typeof record.isnew === "number" ? { isnew: record.isnew } : {},
    ...typeof record.nickname === "string" && record.nickname.length > 0 ? { nickname: record.nickname } : {},
    ...typeof record.headpic === "string" && record.headpic.length > 0 ? { headpic: record.headpic } : {}
  };
}
async function bindLoomySendMsg(rcode, phone, product, fetcher = fetch) {
  const body = buildLoomyAccountBody(product, {
    rcode,
    phone,
    ccode: "86",
    expire: LOOMY_SMS_CODE_TTL_SECONDS
  });
  const data = await postLoomyAccount("/login/thirdAccount/bind/sendMsg", body, product, fetcher);
  const msgid = typeof data?.msgid === "string" ? String(data.msgid) : "";
  if (msgid.length === 0) throw new Error("\u7ED1\u5B9A\u624B\u673A\u53F7\u54CD\u5E94\u7F3A\u5C11 msgid");
  return msgid;
}
async function bindLoomyCheckCode(rcode, mcode, msgid, product, fetcher = fetch) {
  const body = buildLoomyAccountBody(product, {
    rcode,
    mcode,
    msgid,
    expire: LOOMY_SESSION_TTL_SECONDS
  });
  const data = await postLoomyAccount("/login/thirdAccount/bind/checkCode", body, product, fetcher);
  const record = data ?? {};
  const session = typeof record.session === "string" ? record.session : "";
  const userid = typeof record.userid === "string" ? record.userid : "";
  const phone = typeof record.phone === "string" ? record.phone : "";
  if (session.length === 0) throw new Error("\u7ED1\u5B9A\u767B\u5F55\u54CD\u5E94\u7F3A\u5C11 session");
  if (userid.length === 0) throw new Error("\u7ED1\u5B9A\u767B\u5F55\u54CD\u5E94\u7F3A\u5C11 userid");
  return { session, userid, phone };
}
async function bindLoomySkip(rcode, product, fetcher = fetch) {
  const body = buildLoomyAccountBody(product, {
    rcode,
    expire: LOOMY_SESSION_TTL_SECONDS
  });
  const data = await postLoomyAccount("/login/thirdAccount/bind/skip", body, product, fetcher);
  const record = data ?? {};
  const session = typeof record.session === "string" ? record.session : "";
  const userid = typeof record.userid === "string" ? record.userid : "";
  if (session.length === 0) throw new Error("\u5FAE\u4FE1\u767B\u5F55\u54CD\u5E94\u7F3A\u5C11 session");
  if (userid.length === 0) throw new Error("\u5FAE\u4FE1\u767B\u5F55\u54CD\u5E94\u7F3A\u5C11 userid");
  return { session, userid };
}

// vendor/channel-pack/src/loomy-wechat-login.ts
var LOOMY_WECHAT_LOGIN_TIMEOUT_MS = 5 * 60 * 1e3;
var LOOMY_WECHAT_QR_PATH = "/wechat/qr";
var LOOMY_WECHAT_POLL_PATH = "/wechat/poll";
var LOOMY_WECHAT_COMPLETE_PATH = "/wechat/complete";
async function startLoomyWechatLoginFlow(options) {
  const fetcher = options.fetcher ?? fetch;
  const product = options.product;
  const state = {
    uuid: "",
    lastErrcode: "",
    wechatCode: "",
    rcode: "",
    bind: 0,
    nickname: "",
    bindMsgid: ""
  };
  let resolveResult;
  let rejectResult;
  const result = new Promise((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  result.catch(() => {
  });
  let settled = false;
  const settleOk = (value) => {
    if (settled) return;
    settled = true;
    resolveResult(value);
  };
  const settleErr = (error) => {
    if (settled) return;
    settled = true;
    rejectResult(error);
  };
  state.uuid = await fetchLoomyWechatUuid(randomUUID3(), fetcher);
  const server = createServer((request, response) => {
    void handleRequest(request, response, {
      state,
      product,
      fetcher,
      settleOk,
      settleErr
    }).catch((error) => {
      try {
        response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" }).end(`\u5185\u90E8\u9519\u8BEF\uFF1A${error instanceof Error ? error.message : String(error)}`);
      } catch {
      }
    });
  });
  const port = await listenOnRandomPort(server);
  const loginUrl = `http://127.0.0.1:${port}${LOOMY_WECHAT_QR_PATH}`;
  let closed = false;
  let timer;
  const close = async () => {
    if (closed) return;
    closed = true;
    if (timer !== void 0) clearTimeout(timer);
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  };
  const timeoutMs = options.timeoutMs ?? LOOMY_WECHAT_LOGIN_TIMEOUT_MS;
  timer = setTimeout(() => {
    settleErr(new Error(`Loomy \u5FAE\u4FE1\u767B\u5F55\u8D85\u65F6\uFF08${Math.round(timeoutMs / 1e3)} \u79D2\u5185\u672A\u5B8C\u6210\uFF09`));
  }, timeoutMs);
  timer.unref?.();
  result.catch(() => {
  }).finally(() => {
    clearTimeout(timer);
    void close();
  });
  return { loginUrl, result, close };
}
async function handleRequest(request, response, deps) {
  const url = new URL(request.url ?? "/", `http://127.0.0.1:${request.socket.localPort ?? 0}`);
  const { state } = deps;
  if (url.pathname === LOOMY_WECHAT_QR_PATH) {
    const qrDataUrl = await fetchLoomyWechatQrImage(state.uuid, deps.fetcher);
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(renderQrPage(qrDataUrl));
    return;
  }
  if (url.pathname === LOOMY_WECHAT_POLL_PATH) {
    if (state.wechatCode.length > 0) {
      writeJson(response, { status: LOOMY_WECHAT_POLL_STATUS.confirmed });
      return;
    }
    const polled = await pollLoomyWechatOnce(state.uuid, state.lastErrcode, deps.fetcher);
    if (polled.errcode.length > 0) state.lastErrcode = polled.errcode;
    if (polled.status === LOOMY_WECHAT_POLL_STATUS.confirmed && polled.code.length > 0) {
      state.wechatCode = polled.code;
      try {
        const auth = await bindLoomyThirdAccount(polled.code, deps.product, deps.fetcher);
        state.rcode = auth.rcode;
        state.bind = auth.bind;
        state.nickname = auth.nickname ?? "";
        if (auth.bind === 1) {
          const login = await bindLoomySkip(auth.rcode, deps.product, deps.fetcher);
          deps.settleOk({ ...login, phone: "", ...state.nickname.length > 0 ? { nickname: state.nickname } : {} });
          writeJson(response, { status: "done", message: "\u767B\u5F55\u6210\u529F\uFF0C\u53EF\u4EE5\u5173\u95ED\u6B64\u7A97\u53E3\u4E86" });
          return;
        }
        writeJson(response, { status: "need_phone" });
        return;
      } catch (error) {
        deps.settleErr(error);
        writeJson(response, { status: "error", message: error instanceof Error ? error.message : String(error) });
        return;
      }
    }
    writeJson(response, { status: polled.status });
    return;
  }
  if (url.pathname === LOOMY_WECHAT_COMPLETE_PATH && request.method === "POST") {
    const body = await readJsonBody(request);
    const action = typeof body.action === "string" ? body.action : "";
    try {
      if (action === "send_sms") {
        const phone = String(body.phone ?? "");
        state.bindMsgid = await bindLoomySendMsg(state.rcode, phone, deps.product, deps.fetcher);
        writeJson(response, { ok: true });
        return;
      }
      if (action === "send_login_sms") {
        const phone = String(body.phone ?? "");
        state.bindMsgid = await sendLoomySmsCode(phone, deps.product, deps.fetcher);
        writeJson(response, { ok: true });
        return;
      }
      if (action === "verify_login_sms") {
        const phone = String(body.phone ?? "");
        const code = String(body.code ?? "");
        if (state.bindMsgid.length === 0) {
          writeJson(response, { ok: false, message: "\u8BF7\u5148\u83B7\u53D6\u9A8C\u8BC1\u7801" });
          return;
        }
        const login = await loginLoomyBySmsCode(phone, code, state.bindMsgid, deps.product, deps.fetcher);
        deps.settleOk({
          session: login.session,
          userid: login.userid,
          phone,
          nickname: ""
        });
        writeJson(response, { ok: true, done: true });
        return;
      }
      if (action === "verify_sms") {
        const phone = String(body.phone ?? "");
        const code = String(body.code ?? "");
        const login = await bindLoomyCheckCode(
          state.rcode,
          code,
          state.bindMsgid,
          deps.product,
          deps.fetcher
        );
        deps.settleOk({
          session: login.session,
          userid: login.userid,
          phone: login.phone.length > 0 ? login.phone : phone,
          ...state.nickname.length > 0 ? { nickname: state.nickname } : {}
        });
        writeJson(response, { ok: true, done: true });
        return;
      }
      writeJson(response, { ok: false, message: `\u672A\u77E5 action: ${action}` });
    } catch (error) {
      writeJson(response, { ok: false, message: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("Not found");
}
function writeJson(response, payload) {
  response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(payload));
}
async function readJsonBody(request) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    const buf = chunk;
    total += buf.length;
    if (total > 64 * 1024) throw new Error("\u8BF7\u6C42\u4F53\u8FC7\u5927");
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf-8");
  if (text.length === 0) return {};
  try {
    const parsed = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new Error("\u8BF7\u6C42\u4F53\u4E0D\u662F\u5408\u6CD5 JSON");
  }
}
function listenOnRandomPort(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      if (port === 0) {
        reject(new Error("Loomy \u5FAE\u4FE1\u767B\u5F55\u670D\u52A1\u5668\u672A\u80FD\u83B7\u5F97\u7AEF\u53E3"));
        return;
      }
      resolve(port);
    });
  });
}
function renderQrPage(qrDataUrl) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Loomy \u5FAE\u4FE1\u767B\u5F55</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
         font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
         background: #f5f6f8; color: #1f2329; }
  .card { background: #fff; border-radius: 12px; padding: 28px 32px; box-shadow: 0 4px 24px rgba(0,0,0,.08);
          text-align: center; width: 320px; }
  h1 { font-size: 17px; margin: 0 0 4px; font-weight: 600; }
  .sub { font-size: 13px; color: #8a9099; margin-bottom: 18px; }
  .qr { width: 220px; height: 220px; display: block; margin: 0 auto; border: 1px solid #eceef1; border-radius: 8px; }
  .status { margin-top: 16px; font-size: 13px; color: #4e5969; min-height: 20px; }
  .status[data-tone="ok"] { color: #0f9d58; font-weight: 600; }
  .status[data-tone="err"] { color: #d93026; }
  .form { display: none; margin-top: 18px; text-align: left; }
  .form[data-show="1"] { display: block; }
  .form label { display: block; font-size: 12px; color: #8a9099; margin-bottom: 4px; }
  input { width: 100%; box-sizing: border-box; padding: 8px 10px; font-size: 14px; margin-bottom: 10px;
          border: 1px solid #d9dde3; border-radius: 6px; }
  button { width: 100%; padding: 9px; font-size: 14px; border: 0; border-radius: 6px;
           background: #07c160; color: #fff; cursor: pointer; }
  button:disabled { background: #c9cdd4; cursor: not-allowed; }
  button.ghost { background: #f2f3f5; color: #1f2329; margin-top: 8px; }
  .row { display: flex; gap: 8px; }
  .row input { margin-bottom: 10px; }
  .row button { width: auto; white-space: nowrap; padding: 8px 12px; }
  .tabs { display: flex; gap: 8px; margin-bottom: 14px; }
  .tab { width: auto; background: #f2f3f5; color: #4e5969; border: 1px solid #d9dde3; }
  .tab[data-active="1"] { border-color: #07c160; color: #07c160; font-weight: 600; }
</style>
</head>
<body>
  <div class="card">
    <h1>\u767B\u5F55 Loomy</h1>
    <div class="tabs">
      <button class="tab" id="tabWechat" type="button">\u5FAE\u4FE1\u626B\u7801</button>
      <button class="tab" id="tabSms" type="button">\u624B\u673A\u9A8C\u8BC1\u7801</button>
    </div>
    <div id="wechatPane">
      <div class="sub">\u6253\u5F00\u5FAE\u4FE1\u626B\u4E00\u626B\uFF0C\u626B\u63CF\u4E0B\u65B9\u4E8C\u7EF4\u7801</div>
      <img class="qr" id="qr" alt="\u5FAE\u4FE1\u767B\u5F55\u4E8C\u7EF4\u7801" src="${qrDataUrl}">
      <div class="status" id="status">\u7B49\u5F85\u626B\u7801\u2026</div>
    </div>
    <div id="smsPane" style="display:none">
      <label for="smsPhone">\u624B\u673A\u53F7</label>
      <div class="row">
        <input id="smsPhone" type="tel" inputmode="numeric" maxlength="11" placeholder="\u624B\u673A\u53F7">
        <button id="smsSendBtn" type="button">\u83B7\u53D6\u9A8C\u8BC1\u7801</button>
      </div>
      <label for="smsCode">\u77ED\u4FE1\u9A8C\u8BC1\u7801</label>
      <input id="smsCode" type="text" inputmode="numeric" maxlength="6" placeholder="\u77ED\u4FE1\u9A8C\u8BC1\u7801">
      <button id="smsVerifyBtn" type="button">\u767B\u5F55</button>
      <div class="status" id="smsStatus"></div>
    </div>

    <div class="form" id="phoneForm">
      <label for="phone">\u9996\u6B21\u4F7F\u7528\u9700\u7ED1\u5B9A\u624B\u673A\u53F7</label>
      <div class="row">
        <input id="phone" type="tel" inputmode="numeric" maxlength="11" placeholder="\u624B\u673A\u53F7">
        <button id="sendBtn" type="button">\u83B7\u53D6\u9A8C\u8BC1\u7801</button>
      </div>
      <input id="code" type="text" inputmode="numeric" maxlength="6" placeholder="\u77ED\u4FE1\u9A8C\u8BC1\u7801">
      <button id="verifyBtn" type="button">\u5B8C\u6210\u7ED1\u5B9A\u5E76\u767B\u5F55</button>
    </div>
  </div>

<script>
(function () {
  var statusEl = document.getElementById('status');
  var formEl = document.getElementById('phoneForm');
  var phoneEl = document.getElementById('phone');
  var codeEl = document.getElementById('code');
  var sendBtn = document.getElementById('sendBtn');
  var verifyBtn = document.getElementById('verifyBtn');
  var wechatPane = document.getElementById('wechatPane');
  var smsPane = document.getElementById('smsPane');
  var tabWechat = document.getElementById('tabWechat');
  var tabSms = document.getElementById('tabSms');
  var smsPhoneEl = document.getElementById('smsPhone');
  var smsCodeEl = document.getElementById('smsCode');
  var smsStatusEl = document.getElementById('smsStatus');
  var smsSendBtn = document.getElementById('smsSendBtn');
  var smsVerifyBtn = document.getElementById('smsVerifyBtn');
  var stopped = false;

  function setMode(mode) {
    var wechat = mode === 'wechat';
    wechatPane.style.display = wechat ? '' : 'none';
    smsPane.style.display = wechat ? 'none' : '';
    tabWechat.setAttribute('data-active', wechat ? '1' : '0');
    tabSms.setAttribute('data-active', wechat ? '0' : '1');
  }
  tabWechat.addEventListener('click', function () { setMode('wechat') });
  tabSms.addEventListener('click', function () { setMode('sms') });

  function setStatus(text, tone) {
    statusEl.textContent = text;
    if (tone) statusEl.setAttribute('data-tone', tone);
    else statusEl.removeAttribute('data-tone');
  }

  function post(payload) {
    return fetch('${LOOMY_WECHAT_COMPLETE_PATH}', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(function (r) { return r.json(); });
  }

  // \u8F6E\u8BE2\u5FAA\u73AF\uFF1A408/405 \u7EE7\u7EED\uFF1Bneed_phone \u5207\u5230\u7ED1\u5B9A\u8868\u5355\uFF1Bdone \u505C\u6B62\u3002
  function poll() {
    if (stopped) return;
    fetch('${LOOMY_WECHAT_POLL_PATH}')
      .then(function (r) { return r.json(); })
      .then(function (res) {
        if (res.status === 'done') {
          stopped = true;
          setStatus(res.message || '\u767B\u5F55\u6210\u529F\uFF0C\u53EF\u4EE5\u5173\u95ED\u6B64\u7A97\u53E3\u4E86', 'ok');
          formEl.setAttribute('data-show', '0');
          return;
        }
        if (res.status === 'need_phone') {
          stopped = true;
          setStatus('\u5DF2\u626B\u7801\uFF0C\u8BF7\u7ED1\u5B9A\u624B\u673A\u53F7');
          formEl.setAttribute('data-show', '1');
          return;
        }
        if (res.status === 'expired') {
          stopped = true;
          setStatus('\u4E8C\u7EF4\u7801\u5DF2\u5931\u6548\uFF0C\u8BF7\u5173\u95ED\u7A97\u53E3\u540E\u91CD\u8BD5', 'err');
          return;
        }
        if (res.status === 'cancelled') {
          stopped = true;
          setStatus('\u4F60\u5DF2\u53D6\u6D88\u6388\u6743\uFF0C\u8BF7\u5173\u95ED\u7A97\u53E3\u540E\u91CD\u8BD5', 'err');
          return;
        }
        if (res.status === 'error') {
          setStatus(res.message || '\u5FAE\u4FE1\u6388\u6743\u5931\u8D25', 'err');
          stopped = true;
          return;
        }
        // \u26A0\uFE0F scanned\uFF08404\uFF09\u53EA\u662F\u300C\u5DF2\u626B\u7801\u5F85\u786E\u8BA4\u300D\uFF0C**\u5FC5\u987B\u7EE7\u7EED\u8F6E\u8BE2**\u7B49 405\u3002
        // \u65E9\u671F\u628A 404/405 \u8BFB\u53CD\uFF0C\u5BFC\u81F4\u6B64\u5904\u6C38\u8FDC\u505C\u5728\u300C\u5DF2\u626B\u7801\uFF0C\u8BF7\u5728\u624B\u673A\u4E0A\u786E\u8BA4\u300D\u3002
        if (res.status === 'scanned') setStatus('\u5DF2\u626B\u7801\uFF0C\u8BF7\u5728\u624B\u673A\u4E0A\u786E\u8BA4');
        else setStatus('\u7B49\u5F85\u626B\u7801\u2026');
        setTimeout(poll, 1200);
      })
      .catch(function () {
        // \u7F51\u7EDC\u6296\u52A8\u4E0D\u7EC8\u6B62\u8F6E\u8BE2\uFF08\u957F\u8F6E\u8BE2\u5076\u53D1\u5931\u8D25\u662F\u5E38\u6001\uFF09\u3002
        setTimeout(poll, 2000);
      });
  }

  sendBtn.addEventListener('click', function () {
    var phone = (phoneEl.value || '').replace(/\\D/g, '');
    if (phone.length !== 11) { setStatus('\u8BF7\u8F93\u5165 11 \u4F4D\u624B\u673A\u53F7', 'err'); return; }
    sendBtn.disabled = true;
    setStatus('\u6B63\u5728\u53D1\u9001\u9A8C\u8BC1\u7801\u2026');
    post({ action: 'send_sms', phone: phone })
      .then(function (res) {
        if (res.ok) setStatus('\u9A8C\u8BC1\u7801\u5DF2\u53D1\u9001\u81F3 ' + phone);
        else setStatus(res.message || '\u53D1\u9001\u5931\u8D25', 'err');
      })
      .catch(function () { setStatus('\u53D1\u9001\u5931\u8D25\uFF0C\u8BF7\u91CD\u8BD5', 'err'); })
      .finally(function () { sendBtn.disabled = false; });
  });

  smsSendBtn.addEventListener('click', function () {
    var phone = (smsPhoneEl.value || '').replace(/\\D/g, '');
    if (phone.length !== 11) { smsStatusEl.textContent = '\u8BF7\u8F93\u5165 11 \u4F4D\u624B\u673A\u53F7'; return; }
    smsSendBtn.disabled = true;
    smsStatusEl.textContent = '\u6B63\u5728\u53D1\u9001\u9A8C\u8BC1\u7801\u2026';
    post({ action: 'send_login_sms', phone: phone })
      .then(function (res) {
        if (res.ok) smsStatusEl.textContent = '\u9A8C\u8BC1\u7801\u5DF2\u53D1\u9001\u81F3 ' + phone;
        else smsStatusEl.textContent = res.message || '\u53D1\u9001\u5931\u8D25';
      })
      .catch(function () { smsStatusEl.textContent = '\u53D1\u9001\u5931\u8D25\uFF0C\u8BF7\u91CD\u8BD5'; })
      .finally(function () { smsSendBtn.disabled = false; });
  });

  smsVerifyBtn.addEventListener('click', function () {
    var phone = (smsPhoneEl.value || '').replace(/\\D/g, '');
    var code = (smsCodeEl.value || '').replace(/\\D/g, '');
    if (phone.length !== 11) { smsStatusEl.textContent = '\u8BF7\u8F93\u5165 11 \u4F4D\u624B\u673A\u53F7'; return; }
    if (code.length === 0) { smsStatusEl.textContent = '\u8BF7\u8F93\u5165\u77ED\u4FE1\u9A8C\u8BC1\u7801'; return; }
    smsVerifyBtn.disabled = true;
    smsStatusEl.textContent = '\u6B63\u5728\u767B\u5F55\u2026';
    post({ action: 'verify_login_sms', phone: phone, code: code })
      .then(function (res) {
        if (res.ok && res.done) smsStatusEl.textContent = '\u767B\u5F55\u6210\u529F\uFF0C\u53EF\u4EE5\u5173\u95ED\u6B64\u7A97\u53E3\u4E86';
        else smsStatusEl.textContent = res.message || '\u9A8C\u8BC1\u7801\u9519\u8BEF\uFF0C\u8BF7\u91CD\u8BD5';
      })
      .catch(function () { smsStatusEl.textContent = '\u767B\u5F55\u5931\u8D25\uFF0C\u8BF7\u91CD\u8BD5'; })
      .finally(function () { smsVerifyBtn.disabled = false; });
  });

  verifyBtn.addEventListener('click', function () {
    var phone = (phoneEl.value || '').replace(/\\D/g, '');
    var code = (codeEl.value || '').replace(/\\D/g, '');
    if (phone.length !== 11) { setStatus('\u8BF7\u8F93\u5165 11 \u4F4D\u624B\u673A\u53F7', 'err'); return; }
    if (code.length === 0) { setStatus('\u8BF7\u8F93\u5165\u77ED\u4FE1\u9A8C\u8BC1\u7801', 'err'); return; }
    verifyBtn.disabled = true;
    setStatus('\u6B63\u5728\u5B8C\u6210\u7ED1\u5B9A\u2026');
    post({ action: 'verify_sms', phone: phone, code: code })
      .then(function (res) {
        if (res.ok && res.done) setStatus('\u767B\u5F55\u6210\u529F\uFF0C\u53EF\u4EE5\u5173\u95ED\u6B64\u7A97\u53E3\u4E86', 'ok');
        else setStatus(res.message || '\u9A8C\u8BC1\u7801\u9519\u8BEF\uFF0C\u8BF7\u91CD\u8BD5', 'err');
      })
      .catch(function () { setStatus('\u7ED1\u5B9A\u5931\u8D25\uFF0C\u8BF7\u91CD\u8BD5', 'err'); })
      .finally(function () { verifyBtn.disabled = false; });
  });

  poll();
})();
</script>
</body>
</html>`;
}

// vendor/channel-pack/src/loomy-product.ts
var LOOMY_EFFORTS = ["low", "medium", "high"];
var LOOMY_DEFAULT_EFFORT = "high";
var LOOMY_FALLBACK_MODELS = [
  { id: "spark-x2.6", name: "Spark-X2.6 \u6B63\u5F0F\u7248 \xB7 x2.5", contextWindow: 1048576, efforts: [...LOOMY_EFFORTS], defaultEffort: LOOMY_DEFAULT_EFFORT },
  { id: "DeepSeek-V4.1-Flash", name: "DeepSeek V4.1 Flash \xB7 x2.0", contextWindow: 1048576, efforts: [...LOOMY_EFFORTS], defaultEffort: LOOMY_DEFAULT_EFFORT },
  { id: "deepseek-v4-flash-1017", name: "DeepSeek V4.1 Flash 1017 \xB7 x2.0", contextWindow: 1048576, efforts: [...LOOMY_EFFORTS], defaultEffort: LOOMY_DEFAULT_EFFORT },
  { id: "GLM-5.3-Flash", name: "GLM 5.3 Flash \xB7 x0.8", contextWindow: 1048576, efforts: [...LOOMY_EFFORTS], defaultEffort: LOOMY_DEFAULT_EFFORT },
  { id: "qwen3.8-flash", name: "qwen 3.8 flash \xB7 x0.8", contextWindow: 1e6, efforts: [...LOOMY_EFFORTS], defaultEffort: LOOMY_DEFAULT_EFFORT },
  { id: "mimo-v2.5", name: "MiMo V2.5 \xB7 x3.3", contextWindow: 1024e3, efforts: [...LOOMY_EFFORTS], defaultEffort: LOOMY_DEFAULT_EFFORT },
  { id: "auto", name: "\u81EA\u52A8 \xB7 \u5747\u8861", contextWindow: 0 }
];
var LOOMY = {
  id: "loomy",
  displayName: "Loomy (\u8BAF\u98DE)",
  apiBase: LOOMY_API_BASE,
  accountBase: LOOMY_ACCOUNT_BASE,
  // 取自 `.env.prod`（VITE_XFYUN_ACCESS_KEY_ID / _SECRET / _APP_ID）。
  accessKeyId: "2thryby66wxi53sk",
  accessKeySecret: "zsak6eadrbawz683wf5r3m2snrwj868r",
  appId: "GM3LOOMY",
  defaultCredentialRef: "LOOMY_ACCESS_TOKEN",
  fallbackModels: LOOMY_FALLBACK_MODELS
};
export {
  LOOMY,
  LOOMY_CLIENT_BODY_COMMENT,
  LOOMY_CLIENT_USER_AGENT,
  LOOMY_CLIENT_VERSION,
  LOOMY_REQUEST_TIMEOUT_MS,
  LOOMY_SESSION_TTL_SECONDS,
  LOOMY_WECHAT_LOGIN_TIMEOUT_MS,
  loginLoomyBySmsCode,
  loomyBusinessHeaders,
  loomyChatHeaders,
  newTraceparent,
  sendLoomySmsCode,
  sessionAffinity,
  startLoomyWechatLoginFlow
};
