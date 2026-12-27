/**
 * config.js - 集中配置与通用工具
 * ---------------------------------------------------------------
 * 由 popup.html、background.js、content.js 共同加载（globalThis.OtpConfig）。
 * 所有默认配置项、白名单匹配规则、响应解析与日志写入集中在此，便于二次开发。
 * 不采集、不保存用户密码与 Cookie；所有网络请求均携带 credentials:'omit'。
 */
(function (root) {
  'use strict';

  const STORAGE_KEYS = Object.freeze({
    CONFIG: 'otp_autofill_config',
    LOGS: 'otp_autofill_logs',
    CACHE: 'otp_autofill_cache'
  });

  const LIMITS = Object.freeze({
    MAX_LOGS: 100,
    MAX_WHITELIST: 50,
    MAX_CODE_LENGTH: 32,
    MAX_HEADERS: 12,
    MIN_TIMEOUT_MS: 1000,
    MAX_TIMEOUT_MS: 30000,
    MAX_RETRIES: 3,
    MAX_CACHE_TTL_MS: 600000,
    DEFAULT_TIMEOUT_MS: 8000
  });

  /** 禁止配置的请求头，避免扩展触碰用户 Cookie 或伪造浏览器标识 */
  const FORBIDDEN_HEADERS = Object.freeze([
    'cookie', 'set-cookie', 'host', 'content-length',
    'origin', 'referer', 'proxy-authorization'
  ]);

  /** 默认配置：不硬编码任何真实接口地址或密钥 */
  const DEFAULT_CONFIG = Object.freeze({
    version: 1,
    whitelist: [],
    source: {
      mode: 'http', // 'http' | 'webhook' | 'manual'
      http: {
        url: '',
        method: 'GET',
        headers: [],
        bodyTemplate: '',
        codePath: 'code',
        timeoutMs: 8000,
        retries: 1,
        retryDelayMs: 800,
        cacheTtlMs: 60000
      },
      webhook: {
        url: '',
        method: 'GET',
        headers: [],
        bodyTemplate: '',
        codePath: 'code',
        timeoutMs: 8000,
        retries: 1,
        retryDelayMs: 800,
        cacheTtlMs: 60000
      },
      manualCode: ''
    },
    selector: {
      manualEnabled: false,
      manualCss: ''
    },
    behavior: {
      autoFill: true,
      autoFocus: true,
      autoSubmit: false,
      submitSelector: '',
      notify: true,
      trigger: 'manual' // 'manual' | 'auto'
    },
    iframe: {
      enabled: true,
      allowPattern: ''
    },
    optionalOcr: {
      enabled: false, // 可选增强，默认关闭
      adapter: 'local-digit-template',
      imageSelector: ''
    }
  });

  function cloneDefaults() {
    return JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  }

  /** 将存储中的部分配置与默认值合并，避免字段缺失导致异常 */
  function mergeConfig(raw) {
    const result = cloneDefaults();
    if (!raw || typeof raw !== 'object') return result;
    const mergeInto = (target, src) => {
      for (const key of Object.keys(src || {})) {
        const value = src[key];
        if (value === undefined) continue;
        if (value && typeof value === 'object' && !Array.isArray(value) &&
            target[key] && typeof target[key] === 'object' && !Array.isArray(target[key])) {
          mergeInto(target[key], value);
        } else {
          target[key] = value;
        }
      }
    };
    mergeInto(result, raw);
    result.version = 1;
    return result;
  }

  function escapeRegex(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function clampNumber(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  /**
   * 规范化用户输入的白名单 pattern。
   * 拒绝 <all_urls> 与 *://*/* 等全站通配，防止误授权全部网站。
   */
  function normalizePattern(input) {
    let pattern = String(input || '').trim();
    if (!pattern) return '';
    if (pattern === '<all_urls>' || /^\*?:\/\/\*$/.test(pattern) ||
        /^\*?:\/\/\*\/\*$/.test(pattern)) {
      return '';
    }
    if (!/^[A-Za-z*]+:\/\//.test(pattern)) pattern = 'https://' + pattern;
    pattern = pattern.replace(/^[A-Za-z*]+:\/\//, (m) => m.toLowerCase());
    const pathStart = pattern.indexOf('/', pattern.indexOf('://') + 3);
    if (pathStart === -1) pattern += '/*';
    return pattern;
  }

  /** 将 Chrome match pattern 编译为正则，支持 http/https/* 与 *.domain.com */
  function parseMatchPattern(pattern) {
    const text = String(pattern || '').trim();
    const m = /^(\*|https?):\/\/([^/]+)(\/.*)?$/.exec(text);
    if (!m) return { ok: false, error: '格式应为 https://your-domain.com/*' };
    const scheme = m[1] === '*' ? 'https?' : m[1];
    const hostRaw = m[2];

    let hostPart = hostRaw;
    let portPart = '';
    const colon = hostRaw.lastIndexOf(':');
    if (colon > 0 && /^\d+$/.test(hostRaw.slice(colon + 1))) {
      hostPart = hostRaw.slice(0, colon);
      portPart = ':' + hostRaw.slice(colon + 1);
    }
    if (hostPart === '*' || hostRaw === '*') {
      return { ok: false, error: '不允许全站通配符，请填写具体域名' };
    }
    let hostRegex;
    if (hostPart.startsWith('*.')) {
      const base = hostPart.slice(2);
      if (!base || base.includes('*')) return { ok: false, error: '域名通配符格式无效' };
      hostRegex = '(?:[A-Za-z0-9-]+\\.)?' + escapeRegex(base);
    } else {
      if (hostPart.includes('*')) return { ok: false, error: '域名仅支持 *.example.com 形式' };
      hostRegex = escapeRegex(hostPart);
    }
    const pathRegex = escapeRegex(m[3] || '/*').replace(/\\\*/g, '.*');
    const regex = new RegExp('^' + scheme + '://' + hostRegex + escapeRegex(portPart) + pathRegex + '$', 'i');
    return { ok: true, regex };
  }

  /** 判断 URL 是否命中白名单；非 http(s) 一律拒绝 */
  function isUrlAllowed(url, whitelist) {
    if (!url || !Array.isArray(whitelist) || !whitelist.length) return false;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    } catch (e) {
      return false;
    }
    for (const pattern of whitelist) {
      const compiled = parseMatchPattern(pattern);
      if (compiled.ok && compiled.regex.test(url)) return true;
    }
    return false;
  }

  function getOrigin(url) {
    try { return new URL(url).origin; } catch (e) { return ''; }
  }

  /** 校验自定义接口地址：仅允许 http/https，且不允许内嵌用户名密码 */
  function validateHttpUrl(url) {
    let parsed;
    try { parsed = new URL(String(url || '').trim()); }
    catch (e) { return { ok: false, error: '请输入完整的 http(s) 地址' }; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: '仅支持 http / https 协议' };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, error: '地址中不允许包含账号密码，请使用自有服务的授权头' };
    }
    return { ok: true, origin: parsed.origin };
  }

  /** 过滤危险请求头，确保不采集/携带用户 Cookie */
  function sanitizeHeaders(headers) {
    const out = {};
    const pairs = [];
    if (Array.isArray(headers)) {
      for (const item of headers) {
        if (item && item.name) pairs.push([String(item.name), String(item.value || '')]);
      }
    } else if (headers && typeof headers === 'object') {
      for (const [k, v] of Object.entries(headers)) pairs.push([k, String(v || '')]);
    }
    for (const [name, value] of pairs) {
      const key = name.trim();
      if (!key || FORBIDDEN_HEADERS.includes(key.toLowerCase())) continue;
      if (out[key] === undefined) out[key] = value.trim();
    }
    return out;
  }

  /** 解析弹窗中的 JSON 格式自定义请求头 */
  function parseHeadersJson(text) {
    const raw = String(text || '').trim();
    if (!raw) return [];
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch (e) { throw new Error('请求头不是合法 JSON：' + e.message); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('请求头应为 JSON 对象，例如 {"X-Auth":"token"}');
    }
    const entries = Object.entries(parsed);
    if (entries.length > LIMITS.MAX_HEADERS) {
      throw new Error('请求头最多 ' + LIMITS.MAX_HEADERS + ' 项');
    }
    for (const [k] of entries) {
      if (FORBIDDEN_HEADERS.includes(k.toLowerCase())) {
        throw new Error('禁止配置请求头：' + k + '（本扩展不采集 Cookie / 浏览器标识）');
      }
    }
    return entries.map(([name, value]) => ({ name, value: String(value) }));
  }

  /** 按点分路径读取字段，支持数组下标，如 data.codes.0 */
  function parseByPath(obj, path) {
    const keys = String(path || '').trim().replace(/^\$\.?/, '').split('.').filter(Boolean);
    if (!keys.length) return undefined;
    let cur = obj;
    for (const key of keys) {
      if (cur === null || cur === undefined) return undefined;
      cur = Array.isArray(cur) ? cur[Number(key)] : cur[key];
    }
    return cur;
  }

  const COMMON_CODE_KEYS = Object.freeze([
    'code', 'otp', 'smsCode', 'sms_code', 'vcode', 'verifyCode',
    'verify_code', 'verificationCode', 'verification_code',
    'captcha', 'checkCode', 'authCode', 'token'
  ]);

  /** 从 JSON 或纯文本响应中提取验证码；codePath 优先，其次递归查找常见字段 */
  function extractCode(payload, codePath) {
    if (payload === null || payload === undefined) return '';
    if (codePath && String(codePath).trim()) {
      const value = parseByPath(payload, codePath);
      return (typeof value === 'string' || typeof value === 'number') ? String(value).trim() : '';
    }
    if (typeof payload === 'string' || typeof payload === 'number') {
      return String(payload).trim();
    }
    if (typeof payload === 'object') {
      const lowerKeys = new Set(COMMON_CODE_KEYS.map((k) => k.toLowerCase()));
      const walk = (node, depth) => {
        if (!node || typeof node !== 'object' || depth > 3) return '';
        for (const [k, v] of Object.entries(node)) {
          if (lowerKeys.has(k.toLowerCase()) && (typeof v === 'string' || typeof v === 'number')) {
            return String(v).trim();
          }
        }
        for (const v of Object.values(node)) {
          if (v && typeof v === 'object') {
            const found = walk(v, depth + 1);
            if (found) return found;
          }
        }
        return '';
      };
      return walk(payload, 0);
    }
    return '';
  }

  /** 渲染 POST 模板，占位符按 JSON 字符串转义，避免破坏 JSON 结构 */
  function renderTemplate(template, ctx) {
    const escapeJson = (v) => JSON.stringify(String(v == null ? '' : v)).slice(1, -1);
    const map = {
      url: escapeJson(ctx.url || ''),
      origin: escapeJson(ctx.origin || ''),
      title: escapeJson(ctx.title || ''),
      pathname: escapeJson(ctx.pathname || '')
    };
    return String(template || '').replace(/\{\{\s*(url|origin|title|pathname)\s*\}\}/g,
      (_, key) => map[key] || '');
  }

  /** 写入最近日志（最多保留 MAX_LOGS 条）；调用方不得传入验证码明文 */
  async function addLog(level, message, site) {
    try {
      if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return;
      const key = STORAGE_KEYS.LOGS;
      const data = await chrome.storage.local.get(key);
      const logs = Array.isArray(data[key]) ? data[key] : [];
      logs.unshift({
        ts: Date.now(),
        level: String(level || 'info'),
        message: String(message || '').slice(0, 300),
        site: site ? String(site).slice(0, 200) : ''
      });
      if (logs.length > LIMITS.MAX_LOGS) logs.length = LIMITS.MAX_LOGS;
      await chrome.storage.local.set({ [key]: logs });
    } catch (e) {
      // 日志写入失败不应阻断填入主流程
    }
  }

  function formatTime(ts) {
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, '0');
    return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }

  root.OtpConfig = {
    STORAGE_KEYS,
    LIMITS,
    FORBIDDEN_HEADERS,
    DEFAULT_CONFIG,
    cloneDefaults,
    mergeConfig,
    normalizePattern,
    parseMatchPattern,
    isUrlAllowed,
    getOrigin,
    validateHttpUrl,
    sanitizeHeaders,
    parseHeadersJson,
    parseByPath,
    extractCode,
    renderTemplate,
    clampNumber,
    addLog,
    formatTime
  };
})(globalThis);
