/**
 * 云端行为级测试：在模拟 Chrome MV3 环境中验证清单、工具函数、
 * Service Worker 取码/白名单/缓存/权限逻辑与内容脚本闸门/填入行为。
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const results = [];
const assert = (cond, message) => { if (!cond) throw new Error('断言失败：' + message); };
function check(name, fn) {
  try { fn(); results.push({ ok: true, name }); }
  catch (e) { results.push({ ok: false, name, error: e.message }); }
}
async function checkAsync(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (e) { results.push({ ok: false, name, error: e.message }); }
}
function read(rel) { return fs.readFileSync(path.join(root, rel), 'utf8'); }
function loadVm(rel, sandbox) {
  sandbox.globalThis = sandbox;
  if (!vm.isContext(sandbox)) vm.createContext(sandbox);
  vm.runInContext(read(rel), sandbox, { filename: rel });
  return sandbox;
}

// ---------- 1. 清单与静态资源 ----------
check('manifest MV3 与最小权限', () => {
  const m = JSON.parse(read('manifest.json'));
  assert(m.manifest_version === 3, 'manifest_version');
  assert(!('side_panel' in m) && !('tab_groups' in m), '360 不完整 API');
  assert(m.permissions.every((p) => ['storage', 'activeTab', 'tabs'].includes(p)), 'permissions 扩大');
  assert(m.host_permissions.length === 0, 'host_permissions 应为空');
  assert(m.background.service_worker === 'background.js', 'service_worker');
  assert(m.content_scripts.length === 1 && m.content_scripts[0].all_frames === true, 'content_scripts');
});
check('图标 PNG 签名与本地资源', () => {
  for (const size of [16, 48, 128]) {
    const buf = fs.readFileSync(path.join(root, 'icons', 'icon' + size + '.png'));
    assert(buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), 'PNG ' + size);
  }
  const html = read('popup.html');
  assert(!/<(script|link)[^>]+(src|href)\s*=\s*["']https?:/i.test(html), '存在外网 CDN 引用');
  for (const id of ['banner', 'whitelist', 'patternInput', 'sourceMode', 'ocrAdapter', 'saveConfig', 'fillNow', 'testSource', 'logs']) {
    assert(html.includes('id="' + id + '"'), 'popup.html 缺少 ' + id);
  }
});
check('所有 JS 语法检查', () => {
  for (const file of ['config.js', 'background.js', 'content.js', 'popup.js', 'ocr-adapter.js']) {
    execFileSync(process.execPath, ['--check', path.join(root, file)], { stdio: 'pipe' });
  }
});

// ---------- 2. config.js 工具函数 ----------
const cfgSandbox = loadVm('config.js', { URL, console, setTimeout, clearTimeout, chrome: undefined });
const C = cfgSandbox.OtpConfig;
check('白名单匹配与全站通配拒绝', () => {
  const wl = ['https://your-domain.com/*', 'https://*.corp.example.com:8443/login*'];
  assert(C.isUrlAllowed('https://your-domain.com/login', wl), '基础匹配');
  assert(C.isUrlAllowed('https://a.corp.example.com:8443/login?x=1', wl), '子域+端口');
  assert(C.isUrlAllowed('https://corp.example.com:8443/login', wl), '根域匹配');
  assert(!C.isUrlAllowed('https://evil-your-domain.com/login', wl), '相似域名放行');
  assert(!C.isUrlAllowed('http://your-domain.com/login', wl), 'scheme 放宽');
  assert(!C.isUrlAllowed('javascript:alert(1)', wl), '非 http(s)');
  assert(!C.parseMatchPattern('<all_urls>').ok, 'all_urls');
  assert(!C.parseMatchPattern('https://*/*').ok, '全站通配');
  assert(C.normalizePattern('<all_urls>') === '', 'normalize all_urls');
  assert(C.normalizePattern('your-domain.com') === 'https://your-domain.com/*', 'normalize 域名');
});
check('请求头清洗与校验', () => {
  assert(C.sanitizeHeaders({ Cookie: 'a=b', 'X-Token': ' t ', 'content-length': '1' }).Cookie === undefined, 'Cookie 未过滤');
  assert(C.sanitizeHeaders({ Cookie: 'a=b' })['Cookie'] === undefined, '大小写 Cookie 未过滤');
  assert(C.sanitizeHeaders([{ name: 'X-Auth', value: 'v' }])['X-Auth'] === 'v', '数组形式');
  assert(C.sanitizeHeaders({ 'X-Auth': 'v' })['content-length'] === undefined, 'content-length 未过滤');
  assert(C.parseHeadersJson('{"X-Auth":"v"}')[0].name === 'X-Auth', 'JSON 头解析');
  let threw = false;
  try { C.parseHeadersJson('{"Cookie":"a=b"}'); } catch (e) { threw = true; }
  assert(threw, '未拒绝 Cookie 头');
  assert(!C.validateHttpUrl('https://u:p@api.example.com/x').ok, '未拒绝 URL 内嵌凭据');
});
check('验证码提取、模板转义与配置合并', () => {
  assert(C.extractCode({ code: '123456' }, 'code') === '123456', 'code 字段');
  assert(C.extractCode({ data: { otp: '654321' } }, '') === '654321', '递归常见字段');
  assert(C.extractCode({ data: { codes: ['111111'] } }, 'data.codes.0') === '111111', '数组路径');
  assert(C.extractCode('987654', '') === '987654', '纯文本');
  assert(C.extractCode({ token: 'eyJhbGciOiJIUzI1NiJ9', code: '123456' }, '') === '123456', '不应把鉴权 token 误当验证码');
  assert(C.renderTemplate('{"site":"{{origin}}"}', { origin: 'https://a.com/"x"' }) === '{"site":"https://a.com/\\"x\\""}', 'JSON 转义');
  assert(C.mergeConfig({ whitelist: ['https://a.com/*'] }).source.mode === 'http', '默认合并');
  assert(C.clampNumber(999999, 1000, 30000, 8000) === 30000, '数值夹紧');
});

// ---------- 3. mock Chrome 环境：background.js ----------
function createChromeMock() {
  const store = new Map();
  const listeners = { message: [], storageChanged: [] };
  const calls = { fetch: [], badge: [], permissionRequests: [] };
  let grantedOrigins = new Set();
  const chrome = {
    storage: {
      local: {
        async get(key) { return { [key]: store.get(key) }; },
        async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
        onChanged: { addListener: (fn) => listeners.storageChanged.push(fn) }
      }
    },
    runtime: {
      onMessage: { addListener: (fn) => listeners.message.push(fn) },
      onInstalled: { addListener: () => {} },
      lastError: null
    },
    action: {
      setBadgeText: (o) => calls.badge.push(o.text),
      setBadgeBackgroundColor: () => {}
    },
    permissions: {
      async contains(o) { return o.origins.every((p) => grantedOrigins.has(p)); },
      async request(o) {
        calls.permissionRequests.push(o.origins);
        grantedOrigins = new Set([...grantedOrigins, ...o.origins]);
        return true;
      }
    }
  };
  return { chrome, store, listeners, calls, grant: (o) => grantedOrigins.add(o) };
}
function dispatch(listeners, msg, sender) {
  return new Promise((resolve) => {
    let responded = false;
    for (const fn of listeners) {
      const ret = fn(msg, sender, (resp) => { responded = true; resolve(resp); });
      if (ret !== true && !responded) resolve({ ok: false, error: '同步返回' });
    }
  });
}
async function setupBackground(overrides) {
  const mock = createChromeMock();
  const cfg = C.mergeConfig({
    whitelist: ['https://your-domain.com/*'],
    source: {
      mode: 'http',
      http: {
        url: 'https://api.example.com/otp', method: 'GET',
        headers: [], codePath: 'code', timeoutMs: 1000,
        retries: 1, retryDelayMs: 50, cacheTtlMs: 60000
      }
    }
  });
  Object.assign(cfg, overrides || {});
  mock.store.set(C.STORAGE_KEYS.CONFIG, cfg);
  const fetchResponder = overrides && overrides.__fetch;
  const sandbox = {
    chrome: mock.chrome, URL, console, setTimeout, clearTimeout, AbortController,
    Date, Math, Object, String, Number, Array, JSON, Promise, Error,
    importScripts: (f) => vm.runInContext(read(f), sandbox, { filename: f }),
    fetch: async (url, init) => {
      sandbox.__calls.fetch.push([url, init]);
      return fetchResponder
        ? fetchResponder(url, init)
        : { ok: true, status: 200, statusText: 'OK', url: 'https://api.example.com/otp', text: async () => '{"code":"123456"}' };
    }
  };
  sandbox.__calls = mock.calls;
  loadVm('background.js', sandbox);
  return { ...mock, cfg };
}

await checkAsync('后台：白名单外请求被拒绝且无 fetch', async () => {
  const env = await setupBackground();
  const res = await dispatch(env.listeners.message, { type: 'GET_CODE' }, { tab: { id: 1, url: 'https://evil.com/login' } });
  assert(!res.ok, '白名单外竟然成功');
  assert(env.calls.fetch.length === 0, '白名单外发起了 fetch');
});
await checkAsync('后台：未授权接口域名被拒绝', async () => {
  const env = await setupBackground();
  const res = await dispatch(env.listeners.message, { type: 'GET_CODE' }, { tab: { id: 1, url: 'https://your-domain.com/login' } });
  assert(!res.ok && /尚未授权/.test(res.error), '未给出权限提示：' + res.error);
  assert(env.calls.fetch.length === 0, '未授权时发起了 fetch');
});
await checkAsync('后台：授权后取码成功且 credentials=omit、无 Cookie 头', async () => {
  const env = await setupBackground();
  env.grant('https://api.example.com/*');
  const res = await dispatch(env.listeners.message, { type: 'GET_CODE' }, { tab: { id: 1, url: 'https://your-domain.com/login' } });
  assert(res.ok && res.code === '123456', '取码失败：' + JSON.stringify(res));
  assert(env.calls.fetch.length === 1, 'fetch 次数');
  assert(env.calls.fetch[0][1].credentials === 'omit', 'credentials 非 omit');
  assert(!('Cookie' in env.calls.fetch[0][1].headers), '携带 Cookie 头');
});
await checkAsync('后台：缓存复用与强制刷新', async () => {
  const env = await setupBackground();
  env.grant('https://api.example.com/*');
  const sender = { tab: { id: 1, url: 'https://your-domain.com/login' } };
  await dispatch(env.listeners.message, { type: 'GET_CODE' }, sender);
  const cached = await dispatch(env.listeners.message, { type: 'GET_CODE' }, sender);
  assert(cached.ok && cached.source === 'cache', '未命中缓存');
  assert(env.calls.fetch.length === 1, '缓存期间重复 fetch');
  const forced = await dispatch(env.listeners.message, { type: 'GET_CODE', forceRefresh: true }, sender);
  assert(forced.ok && forced.source === 'http', '强制刷新失败');
  assert(env.calls.fetch.length === 2, '强制刷新未重新 fetch');
});
await checkAsync('后台：超时与重试', async () => {
  let n = 0;
  const env = await setupBackground({
    __fetch: async () => {
      n++;
      if (n === 1) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      return { ok: true, status: 200, statusText: 'OK', url: 'https://api.example.com/otp', text: async () => '{"code":"654321"}' };
    }
  });
  env.grant('https://api.example.com/*');
  const res = await dispatch(env.listeners.message, { type: 'GET_CODE' }, { tab: { id: 1, url: 'https://your-domain.com/login' } });
  assert(res.ok && res.code === '654321' && n === 2, '重试未成功：' + JSON.stringify(res));
});
await checkAsync('后台：iframe 双重校验', async () => {
  const env = await setupBackground();
  env.grant('https://api.example.com/*');
  const sender = { tab: { id: 1, url: 'https://your-domain.com/login' } };
  const blocked = await dispatch(env.listeners.message, { type: 'GET_CODE', frameUrl: 'https://third-party.com/frame' }, sender);
  assert(!blocked.ok && /iframe/.test(blocked.error), '未拦截非法 iframe');
  const allowed = await dispatch(env.listeners.message, { type: 'GET_CODE', frameUrl: 'https://your-domain.com/frame' }, sender);
  assert(allowed.ok, '未放行白名单 iframe');
});
await checkAsync('后台：手动模式', async () => {
  const env = await setupBackground({
    source: {
      mode: 'manual', manualCode: '135790',
      http: C.cloneDefaults().source.http, webhook: C.cloneDefaults().source.webhook
    }
  });
  const res = await dispatch(env.listeners.message, { type: 'GET_CODE' }, { tab: { id: 1, url: 'https://your-domain.com/login' } });
  assert(res.ok && res.code === '135790' && res.source === 'manual', '手动模式失败');
  assert(env.calls.fetch.length === 0, '手动模式发起 fetch');
});
await checkAsync('后台：TEST_SOURCE 使用显式标签页 URL 校验', async () => {
  const env = await setupBackground();
  env.grant('https://api.example.com/*');
  const blocked = await dispatch(env.listeners.message, { type: 'TEST_SOURCE', tabUrl: 'https://evil.com/' }, {});
  assert(!blocked.ok, 'TEST_SOURCE 放行了非白名单站点');
  const ok = await dispatch(env.listeners.message, { type: 'TEST_SOURCE', tabUrl: 'https://your-domain.com/login' }, {});
  assert(ok.ok, 'TEST_SOURCE 白名单内失败');
});
await checkAsync('后台：保存配置不返回含通配符的非法 origin', async () => {
  const env = await setupBackground();
  const res = await dispatch(env.listeners.message, {
    type: 'SAVE_CONFIG',
    config: C.mergeConfig({
      whitelist: ['https://*.corp.example.com/*'],
      source: { http: { url: 'https://api.example.com/otp' } }
    })
  }, {});
  assert(res.ok, '保存失败');
  assert(res.requiredOrigins.every((o) => !o.includes('*')), '返回非法通配符 origin：' + res.requiredOrigins.join(','));
  assert(res.requiredOrigins.every((o) => o === 'https://api.example.com'), '应只申请取码接口 origin：' + res.requiredOrigins.join(','));
});
await checkAsync('后台：重定向到未授权域名必须拒绝', async () => {
  const env = await setupBackground({
    __fetch: async () => ({
      ok: true, status: 200, statusText: 'OK',
      url: 'https://unauthorized-redirect.com/otp',
      text: async () => '{"code":"123456"}'
    })
  });
  env.grant('https://api.example.com/*');
  const res = await dispatch(env.listeners.message, { type: 'GET_CODE' }, { tab: { id: 1, url: 'https://your-domain.com/login' } });
  assert(!res.ok, '跟随重定向到未授权域名仍返回验证码');
});

// ---------- 4. mock DOM：content.js 闸门与填入 ----------
function setupContent(config, url, isTop = true, hasCaptchaImage = false, inputAttrs = null) {
  const listeners = [];
  const storageListeners = [];
  let observers = 0;
  const storageData = { [C.STORAGE_KEYS.CONFIG]: config };
  class FakeEvent { constructor(type, opts) { Object.assign(this, opts, { type }); } }
  class FakeElement {
    constructor(attrs = {}) {
      this.tagName = 'INPUT'; this.attributes = Object.entries(attrs).map(([name, value]) => ({ name, value }));
      this.name = attrs.name || ''; this.id = attrs.id || ''; this.placeholder = attrs.placeholder || '';
      this.type = attrs.type || 'text'; this.maxLength = attrs.maxLength || 6;
      this.disabled = false; this.readOnly = false; this.value = '';
      this.events = []; this.focused = false; this.attrs = {};
      this._value = '';
    }
    getBoundingClientRect() { return { width: 120, height: 30 }; }
    closest() { return null; }
    hasAttribute(k) { return k in this.attrs; }
    getAttribute(k) {
      const found = this.attributes.find((a) => a.name === k);
      return found ? found.value : null;
    }
    setAttribute(k, v) { this.attrs[k] = v; }
    addEventListener() {}
    querySelectorAll() { return []; }
    querySelector() { return null; }
    dispatchEvent(e) { this.events.push(e.type); }
    focus() { this.focused = true; }
    blur() { this.focused = false; }
  }
  Object.defineProperty(FakeElement.prototype, 'value', {
    get() { return this._value; },
    set(v) { this._value = v; }
  });
  const input = new FakeElement(inputAttrs || { autocomplete: 'one-time-code', name: 'smsCode' });
  if (hasCaptchaImage) {
    input.closest = () => ({
      querySelectorAll: (sel) => sel === 'img' ? [{
        className: 'captcha-img', id: '', getAttribute: () => '',
        getBoundingClientRect: () => ({ width: 100, height: 40 })
      }] : []
    });
  }
  const emptyScope = { querySelectorAll: () => [], querySelector: () => null };
  const document = {
    documentElement: emptyScope, body: emptyScope,
    querySelectorAll: (sel) => sel === 'input' ? [input] : [],
    querySelector: () => null,
    createElement: () => ({})
  };
  const chrome = {
    storage: {
      onChanged: { addListener: (fn) => storageListeners.push(fn) },
      local: { async get(key) { return { [key]: storageData[key] }; } }
    },
    runtime: {
      onMessage: { addListener: (fn) => listeners.push(fn) },
      sendMessage: (msg, cb) => { cb({ ok: true, code: '246810', source: 'http' }); },
      lastError: null
    }
  };
  const windowObj = { document, location: { href: url } };
  windowObj.top = isTop ? windowObj : {};
  const sandbox = {
    window: windowObj, document, chrome, location: windowObj.location,
    console, setTimeout, clearTimeout, URL, CSS: { escape: (s) => s },
    WeakSet, WeakMap, Map, Promise, Object, Array, String, Number, Date, Math, JSON, Error,
    HTMLInputElement: FakeElement, HTMLTextAreaElement: class {}, HTMLImageElement: class {},
    Event: FakeEvent, KeyboardEvent: FakeEvent,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    MutationObserver: class { observe() { observers++; } disconnect() {} }
  };
  loadVm('config.js', sandbox);
  loadVm('content.js', sandbox);
  return { listeners, storageListeners, storageData, get observers() { return observers; }, input, sandbox };
}

await checkAsync('内容脚本：白名单外不注册监听、不创建观察器', async () => {
  const cfg = C.mergeConfig({ whitelist: ['https://your-domain.com/*'], behavior: { trigger: 'auto', autoFill: true } });
  const env = setupContent(cfg, 'https://evil.com/login');
  await new Promise((r) => setTimeout(r, 30));
  assert(env.listeners.length === 0, '白名单外注册了消息监听');
  assert(env.observers === 0, '白名单外启动了观察器');
});
await checkAsync('内容脚本：白名单内注册监听并自动观察', async () => {
  const cfg = C.mergeConfig({ whitelist: ['https://your-domain.com/*'], behavior: { trigger: 'auto', autoFill: true } });
  const env = setupContent(cfg, 'https://your-domain.com/login');
  await new Promise((r) => setTimeout(r, 30));
  assert(env.listeners.length === 1, '未注册消息监听');
  assert(env.observers === 1, '未启动观察器');
});
await checkAsync('内容脚本：填入使用原生 setter 并派发事件', async () => {
  const cfg = C.mergeConfig({ whitelist: ['https://your-domain.com/*'], behavior: { trigger: 'manual' } });
  const env = setupContent(cfg, 'https://your-domain.com/login');
  await new Promise((r) => setTimeout(r, 30));
  const resp = await new Promise((resolve) => env.listeners[0]({ type: 'FILL_TRIGGER' }, {}, resolve));
  assert(resp.ok, '填入失败：' + JSON.stringify(resp));
  assert(env.input.value === '246810', '填入值错误：' + env.input.value);
  assert(['input', 'change', 'keyup'].every((t) => env.input.events.includes(t)), '事件缺失：' + env.input.events);
});
await checkAsync('内容脚本：保存配置后已打开页面热生效（无需刷新）', async () => {
  const cfg = C.mergeConfig({ whitelist: ['https://your-domain.com/*'], behavior: { trigger: 'manual' } });
  const env = setupContent(cfg, 'https://evil.com/login');
  await new Promise((r) => setTimeout(r, 20));
  assert(env.listeners.length === 0, '初始白名单外不应注册监听');
  assert(env.storageListeners.length > 0, '未监听配置变化，已打开页面需要刷新才生效');
  const newCfg = C.mergeConfig({ whitelist: ['https://evil.com/*'], behavior: { trigger: 'manual' } });
  env.storageData[C.STORAGE_KEYS.CONFIG] = newCfg;
  for (const fn of env.storageListeners) fn({ [C.STORAGE_KEYS.CONFIG]: { newValue: newCfg } });
  await new Promise((r) => setTimeout(r, 30));
  assert(env.listeners.length === 1, '配置热更新后未注册监听');
});
await checkAsync('内容脚本：name=captcha 且配套图片验证码时应能识别并填入', async () => {
  const cfg = C.mergeConfig({ whitelist: ['https://tlsy17.ivemaf.com/*'], behavior: { trigger: 'manual' } });
  const env = setupContent(cfg, 'https://tlsy17.ivemaf.com/player/login', true, true,
    { name: 'captcha', placeholder: '验证码', type: 'text' });
  await new Promise((r) => setTimeout(r, 30));
  const resp = await new Promise((resolve) => env.listeners[0]({ type: 'FILL_TRIGGER' }, {}, resolve));
  assert(resp.ok && env.input.value === '246810', '真实登录页图形验证码输入框未被识别：' + JSON.stringify(resp));
});

// ---------- 汇总 ----------
let failed = 0;
for (const r of results) {
  console.log((r.ok ? 'PASS  ' : 'FAIL  ') + r.name + (r.ok ? '' : ' -> ' + r.error));
  if (!r.ok) failed++;
}
console.log('\n' + (results.length - failed) + '/' + results.length + ' 通过');
if (failed) process.exitCode = 1;
