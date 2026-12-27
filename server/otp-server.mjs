/**
 * 自有 / 已授权系统的验证码签发与答案查询服务（零第三方依赖，Node.js 18+）
 *
 * 合规边界：
 * - 验证码由本服务自己生成并签发，答案只保存在本服务内存里；
 * - 不抓取、不识别任何第三方站点的图片验证码，不接打码平台；
 * - 查询接口需自有鉴权（X-Api-Key），不携带/不设置任何 Cookie。
 *
 * 启动：
 *   OTP_API_KEY=your-own-secret node server/otp-server.mjs
 * 未设置 OTP_API_KEY 时会随机生成一个仅本机可用的临时密钥并打印在控制台。
 */
import http from 'node:http';
import crypto from 'node:crypto';
import { URL, pathToFileURL } from 'node:url';

const TTL_MS = Number(process.env.OTP_TTL_MS || 60000);
const CODE_LEN = 6;
const MAX_BODY = 4096;
const RATE_LIMIT_PER_MIN = 120;

/** ticket -> { code, expiresAt } */
const store = new Map();
const hits = new Map();

function cleanExpired(now = Date.now()) {
  for (const [ticket, item] of store) {
    if (item.expiresAt <= now) store.delete(ticket);
  }
  if (hits.size > 500) {
    for (const [key, v] of hits) {
      if (now - v.start > 60000) hits.delete(key);
    }
  }
}

function rateLimited(ip) {
  const now = Date.now();
  const rec = hits.get(ip);
  if (!rec || now - rec.start > 60000) {
    hits.set(ip, { start: now, count: 1 });
    return false;
  }
  rec.count += 1;
  return rec.count > RATE_LIMIT_PER_MIN;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function randomCode() {
  const bytes = crypto.randomBytes(CODE_LEN);
  let out = '';
  for (let i = 0; i < CODE_LEN; i++) out += String(bytes[i] % 10);
  return out;
}

/** 7 段数码笔画坐标，只输出几何路径，SVG 源码中不含验证码明文 */
const SEGMENTS = {
  a: [10, 10, 50, 10], b: [50, 10, 50, 40], c: [50, 40, 50, 70],
  d: [10, 70, 50, 70], e: [10, 40, 10, 70], f: [10, 10, 10, 40],
  g: [10, 40, 50, 40]
};
const DIGIT_SEGMENTS = {
  '0': 'abcdef', '1': 'bc', '2': 'abged', '3': 'abgcd', '4': 'fgbc',
  '5': 'afgcd', '6': 'afgecd', '7': 'abc', '8': 'abcdefg', '9': 'abfgcd'
};

function escapeXml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function renderCaptchaSvg(code) {
  const width = 60 * CODE_LEN + 24;
  const height = 90;
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="100%" height="100%" fill="#f6f9ff"/>`
  ];
  // 干扰线
  for (let i = 0; i < 5; i++) {
    const x1 = crypto.randomInt(0, width);
    const y1 = crypto.randomInt(5, height - 5);
    const x2 = crypto.randomInt(0, width);
    const y2 = crypto.randomInt(5, height - 5);
    parts.push(`<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#b9d0f5" stroke-width="1.5"/>`);
  }
  for (let i = 0; i < code.length; i++) {
    const digit = code[i];
    const segs = DIGIT_SEGMENTS[digit] || '';
    const angle = crypto.randomInt(-16, 17);
    const dx = 12 + i * 60 + crypto.randomInt(-3, 4);
    const dy = 4 + crypto.randomInt(-4, 5);
    const color = ['#2357b8', '#1b6b5c', '#7a3fa0'][crypto.randomInt(0, 3)];
    parts.push(`<g transform="translate(${dx} ${dy}) rotate(${angle} 30 40)" stroke="${color}" stroke-width="5" stroke-linecap="round" fill="none">`);
    for (const key of segs) {
      const [x1, y1, x2, y2] = SEGMENTS[key];
      parts.push(`<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>`);
    }
    parts.push('</g>');
  }
  parts.push('</svg>');
  return parts.join('');
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export function createServer(options = {}) {
  const apiKey = options.apiKey !== undefined ? options.apiKey : (process.env.OTP_API_KEY || '');
  const ttlMs = options.ttlMs || TTL_MS;

  return http.createServer(async (req, res) => {
    const ip = (req.socket.remoteAddress || 'local').replace(/^::ffff:/, '');
    cleanExpired();
    if (rateLimited(ip)) return sendJson(res, 429, { error: '请求过于频繁' });

    let url;
    try { url = new URL(req.url, 'http://localhost'); }
    catch { return sendJson(res, 400, { error: '非法 URL' }); }
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    // 1) 签发新验证码：返回 ticket 和图片地址，答案仅存服务端
    if (method === 'GET' && pathname === '/api/captcha') {
      const ticket = crypto.randomBytes(12).toString('hex');
      const code = randomCode();
      store.set(ticket, { code, expiresAt: Date.now() + ttlMs });
      return sendJson(res, 200, {
        ticket,
        imageUrl: '/captcha/' + ticket + '.svg',
        expiresAt: Date.now() + ttlMs
      });
    }

    // 2) 输出验证码图片（SVG 中不包含明文答案）
    const imgMatch = /^\/captcha\/([a-f0-9]{24})\.svg$/.exec(pathname);
    if (method === 'GET' && imgMatch) {
      const item = store.get(imgMatch[1]);
      if (!item || item.expiresAt <= Date.now()) {
        return sendJson(res, 404, { error: '验证码不存在或已过期' });
      }
      const svg = renderCaptchaSvg(item.code);
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      return res.end(svg);
    }

    // 3) 答案查询接口（扩展的取码来源指向这里）
    //    必须带 X-Api-Key；不指定 ticket 时返回当前最新未过期的验证码
    if (method === 'GET' && pathname === '/api/otp') {
      if (!apiKey || !safeEqual(req.headers['x-api-key'], apiKey)) {
        return sendJson(res, 401, { error: '缺少或错误的 X-Api-Key' });
      }
      const ticket = url.searchParams.get('ticket');
      let item;
      if (ticket) {
        item = store.get(ticket);
      } else {
        for (const [k, v] of store) {
          if (v.expiresAt > Date.now()) item = v;
        }
      }
      if (!item || item.expiresAt <= Date.now()) {
        return sendJson(res, 404, { error: '暂无有效验证码' });
      }
      return sendJson(res, 200, { code: item.code });
    }

    // 4) 登录表单校验接口：核对 ticket 与用户输入的验证码，匹配后一次性销毁
    if (method === 'POST' && pathname === '/api/verify') {
      let payload;
      try { payload = JSON.parse(await readBody(req) || '{}'); }
      catch { return sendJson(res, 400, { error: '请求体不是合法 JSON' }); }
      const ticket = String(payload.ticket || '');
      const code = String(payload.code || '').trim();
      const item = store.get(ticket);
      if (!item || item.expiresAt <= Date.now()) {
        return sendJson(res, 400, { ok: false, error: '验证码不存在或已过期' });
      }
      if (!safeEqual(code, item.code)) {
        store.delete(ticket);
        return sendJson(res, 400, { ok: false, error: '验证码不正确' });
      }
      store.delete(ticket);
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { error: '未找到接口' });
  });
}

// 直接运行时启动监听
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const host = process.env.OTP_HOST || '127.0.0.1';
  const port = Number(process.env.OTP_PORT || 8787);
  let key = process.env.OTP_API_KEY || '';
  if (!key && host === '127.0.0.1') {
    key = crypto.randomBytes(16).toString('hex');
    console.log('[OTP] 未设置 OTP_API_KEY，已生成本机临时密钥：' + key);
  }
  if (!key) {
    console.error('[OTP] 非本机监听必须设置 OTP_API_KEY');
    process.exit(1);
  }
  createServer({ apiKey: key }).listen(port, host, () => {
    console.log(`[OTP] 服务已启动：http://${host}:${port}`);
    console.log('[OTP] 签发：GET /api/captcha | 图片：GET /captcha/:ticket.svg');
    console.log('[OTP] 取码：GET /api/otp (Header: X-Api-Key) | 校验：POST /api/verify');
  });
}
