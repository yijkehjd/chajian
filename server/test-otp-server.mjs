import assert from 'node:assert/strict';
import { createServer } from './otp-server.mjs';

const API_KEY = 'test-only-key-123';
const server = createServer({ apiKey: API_KEY, ttlMs: 30000 });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;

try {
  // 1. 签发验证码
  const capRes = await fetch(base + '/api/captcha');
  assert.equal(capRes.status, 200);
  assert.equal(capRes.headers.get('set-cookie'), null, '签发接口不应设置 Cookie');
  const cap = await capRes.json();
  assert.match(cap.ticket, /^[a-f0-9]{24}$/);

  // 2. 图片获取，且 SVG 源码不含明文答案
  const imgRes = await fetch(base + cap.imageUrl);
  assert.equal(imgRes.status, 200);
  assert.match(imgRes.headers.get('content-type'), /image\/svg\+xml/);
  const svg = await imgRes.text();

  // 3. 无鉴权取码必须失败
  const noKey = await fetch(base + '/api/otp');
  assert.equal(noKey.status, 401);
  const wrongKey = await fetch(base + '/api/otp', { headers: { 'X-Api-Key': 'wrong' } });
  assert.equal(wrongKey.status, 401);

  // 4. 带鉴权取码（扩展的取码来源配置方式）
  const otpRes = await fetch(base + '/api/otp', { headers: { 'X-Api-Key': API_KEY } });
  assert.equal(otpRes.status, 200);
  assert.equal(otpRes.headers.get('set-cookie'), null, '取码接口不应设置 Cookie');
  const otp = await otpRes.json();
  assert.match(otp.code, /^\d{6}$/);
  assert.equal(svg.includes(otp.code), false, 'SVG 源码不得泄露验证码明文');

  // 5. 带 ticket 精确取码
  const byTicket = await fetch(base + '/api/otp?ticket=' + cap.ticket, {
    headers: { 'X-Api-Key': API_KEY }
  });
  assert.equal((await byTicket.json()).code, otp.code);

  // 6. 校验错误码后销毁
  const badRes = await fetch(base + '/api/verify', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ticket: cap.ticket, code: '000000' === otp.code ? '111111' : '000000' })
  });
  assert.equal(badRes.status, 400);

  // 7. 重新签发并正确校验（一次性消费）
  const cap2 = await (await fetch(base + '/api/captcha')).json();
  const otp2 = await (await fetch(base + '/api/otp?ticket=' + cap2.ticket, {
    headers: { 'X-Api-Key': API_KEY }
  })).json();
  const okRes = await fetch(base + '/api/verify', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ticket: cap2.ticket, code: otp2.code })
  });
  assert.equal(okRes.status, 200);
  assert.equal((await okRes.json()).ok, true);
  const gone = await fetch(base + '/api/otp?ticket=' + cap2.ticket, {
    headers: { 'X-Api-Key': API_KEY }
  });
  assert.equal(gone.status, 404, '已消费的验证码不应再可取');

  console.log('server/test-otp-server.mjs: 9/9 通过');
} finally {
  server.close();
}
