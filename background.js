/**
 * background.js - Manifest V3 Service Worker
 * ---------------------------------------------------------------
 * 职责：
 *  1. 使用 chrome.storage.local 持久化配置与最近日志；
 *  2. 对每一条取码请求做白名单二次校验（top tab URL + iframe URL）；
 *  3. 请求用户自有验证码接口 / 转发 Webhook，支持超时、重试、结果缓存；
 *  4. 使用 badge 显示成功/失败提示，不额外申请 notifications 权限。
 * 仅使用 chrome.runtime / chrome.storage / chrome.tabs / chrome.action /
 * chrome.permissions（按需主机权限）与 fetch。
 */
/* global importScripts, OtpConfig */
importScripts('config.js');

(function () {
  'use strict';
  const C = globalThis.OtpConfig;
  const badgeTimers = Object.create(null);
  const fillLocks = new Map(); // tabId -> { token, expiresAt }

  async function getConfig() {
    const data = await chrome.storage.local.get(C.STORAGE_KEYS.CONFIG);
    return C.mergeConfig(data[C.STORAGE_KEYS.CONFIG]);
  }

  async function log(level, message, site) {
    await C.addLog(level, message, site);
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** 检查目标接口域名是否已通过用户按需授权 */
  async function ensureHostPermission(url) {
    if (!chrome.permissions || !chrome.permissions.contains) {
      return {
        ok: false,
        error: '当前浏览器不支持按需主机权限，请在 manifest.json 的 host_permissions 中固定授权该接口域名'
      };
    }
    const origin = C.getOrigin(url);
    if (!origin) return { ok: false, error: '接口地址无效' };
    const granted = await chrome.permissions.contains({ origins: [origin + '/*'] });
    if (!granted) {
      return {
        ok: false,
        error: '尚未授权接口域名 ' + origin + '，请在扩展弹窗点击“保存并授权”'
      };
    }
    return { ok: true };
  }

  /** 单次请求验证码接口；credentials:'omit' 确保不携带任何页面 Cookie */
  async function fetchCodeOnce(src, site) {
    const urlCheck = C.validateHttpUrl(src.url);
    if (!urlCheck.ok) return { ok: false, error: '验证码接口地址无效：' + urlCheck.error };
    const perm = await ensureHostPermission(src.url);
    if (!perm.ok) return perm;

    const method = String(src.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'POST') {
      return { ok: false, error: '仅支持 GET 或 POST 请求方法' };
    }
    const headers = C.sanitizeHeaders(src.headers);
    const init = {
      method,
      headers,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'follow'
    };
    if (method === 'POST') {
      init.body = (src.bodyTemplate && src.bodyTemplate.trim())
        ? C.renderTemplate(src.bodyTemplate, {
            url: site.url, origin: site.origin,
            title: site.title, pathname: site.pathname
          })
        : '{}';
      const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
      if (!hasContentType) init.headers['Content-Type'] = 'application/json; charset=utf-8';
    }

    const timeoutMs = C.clampNumber(src.timeoutMs, C.LIMITS.MIN_TIMEOUT_MS, C.LIMITS.MAX_TIMEOUT_MS, C.LIMITS.DEFAULT_TIMEOUT_MS);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(src.url, Object.assign({}, init, { signal: controller.signal }));
      if (!resp.ok) {
        return { ok: false, error: '接口返回 HTTP ' + resp.status + ' ' + (resp.statusText || '') };
      }
      const text = await resp.text();
      let payload;
      try { payload = JSON.parse(text); }
      catch (e) { payload = text; }
      const code = C.extractCode(payload, src.codePath);
      if (!code) {
        return {
          ok: false,
          error: '未从响应中解析到验证码（字段路径：' + (src.codePath || '自动识别') + '，响应体长度 ' + text.length + '）'
        };
      }
      if (code.length > C.LIMITS.MAX_CODE_LENGTH) {
        return { ok: false, error: '验证码长度异常（超过 ' + C.LIMITS.MAX_CODE_LENGTH + ' 字符）' };
      }
      return { ok: true, code };
    } catch (err) {
      if (err && err.name === 'AbortError') {
        return { ok: false, error: '请求超时（' + timeoutMs + 'ms）' };
      }
      return { ok: false, error: '接口请求失败：' + (err && err.message ? err.message : String(err)) };
    } finally {
      clearTimeout(timer);
    }
  }

  /** 按配置获取验证码，含重试与最近结果缓存，避免重复消费一次性验证码 */
  async function acquireCode(config, forceRefresh, site) {
    const mode = config.source.mode;
    if (mode === 'manual') {
      const code = String(config.source.manualCode || '').trim();
      if (!code) return { ok: false, error: '手动验证码为空，请在弹窗中填写' };
      if (code.length > C.LIMITS.MAX_CODE_LENGTH) return { ok: false, error: '手动验证码长度异常' };
      return { ok: true, code, source: 'manual' };
    }

    const src = mode === 'webhook' ? config.source.webhook : config.source.http;
    const cacheKey = mode + '|' + src.url + '|' + (src.codePath || '');
    const ttl = C.clampNumber(src.cacheTtlMs, 0, C.LIMITS.MAX_CACHE_TTL_MS, 60000);
    const cacheData = await chrome.storage.local.get(C.STORAGE_KEYS.CACHE);
    const store = cacheData[C.STORAGE_KEYS.CACHE] || {};
    const cached = store[cacheKey];
    if (!forceRefresh && ttl > 0 && cached && cached.code && cached.expiresAt > Date.now()) {
      return { ok: true, code: cached.code, source: 'cache' };
    }

    const retries = Math.floor(C.clampNumber(src.retries, 0, C.LIMITS.MAX_RETRIES, 1));
    const retryDelay = C.clampNumber(src.retryDelayMs, 100, 5000, 800);
    let lastError = '未知错误';
    for (let attempt = 0; attempt <= retries; attempt++) {
      const res = await fetchCodeOnce(src, site);
      if (res.ok) {
        store[cacheKey] = { code: res.code, expiresAt: Date.now() + ttl };
        const keys = Object.keys(store);
        if (keys.length > 5) {
          keys.sort((a, b) => (store[a].expiresAt || 0) - (store[b].expiresAt || 0));
          delete store[keys[0]];
        }
        await chrome.storage.local.set({ [C.STORAGE_KEYS.CACHE]: store });
        return { ok: true, code: res.code, source: mode };
      }
      lastError = res.error;
      if (attempt < retries) await sleep(retryDelay * (attempt + 1));
    }
    return { ok: false, error: lastError };
  }

  /** 后台白名单闸门：标签页顶层 URL 必须命中白名单，iframe 还需满足子框架规则 */
  function verifyAllowed(sender, frameUrl, config, explicitTabUrl) {
    const tabUrl = (sender && sender.tab && sender.tab.url) || explicitTabUrl;
    if (!tabUrl || !C.isUrlAllowed(tabUrl, config.whitelist)) {
      return { ok: false, error: '当前站点不在白名单中，已拒绝操作' };
    }
    if (frameUrl && frameUrl !== tabUrl) {
      if (!config.iframe.enabled) {
        return { ok: false, error: 'iframe 支持未开启' };
      }
      const patterns = config.iframe.allowPattern
        ? [config.iframe.allowPattern]
        : config.whitelist;
      if (!C.isUrlAllowed(frameUrl, patterns)) {
        return { ok: false, error: 'iframe 地址不在允许范围内' };
      }
    }
    return { ok: true, tabUrl };
  }

  function setBadge(status) {
    const text = status === 'ok' ? 'OK' : '!';
    const color = status === 'ok' ? '#16a34a' : '#dc2626';
    chrome.action.setBadgeBackgroundColor({ color });
    chrome.action.setBadgeText({ text });
    const timerKey = status === 'ok' ? 'ok' : 'err';
    if (badgeTimers[timerKey]) clearTimeout(badgeTimers[timerKey]);
    badgeTimers[timerKey] = setTimeout(() => {
      chrome.action.setBadgeText({ text: '' });
    }, status === 'ok' ? 4000 : 6000);
  }

  function acquireFillLock(tabId) {
    const now = Date.now();
    const current = fillLocks.get(tabId);
    if (current && current.expiresAt > now) return { ok: false, token: null };
    const token = String(now) + '-' + Math.random().toString(36).slice(2);
    fillLocks.set(tabId, { token, expiresAt: now + 8000 });
    return { ok: true, token };
  }

  function releaseFillLock(tabId, token) {
    const current = fillLocks.get(tabId);
    if (current && current.token === token) fillLocks.delete(tabId);
  }

  /** 收集配置与来源 URL 中需要按需授权的 origin */
  function collectRequiredOrigins(config) {
    const origins = new Set();
    for (const pattern of config.whitelist) {
      const m = /^(\*|https?):\/\/([^/]+)/.exec(pattern);
      if (m && m[2] !== '*') origins.add((m[1] === '*' ? 'https' : m[1]) + '://' + m[2]);
    }
    if (config.source.mode === 'http' || config.source.mode === 'webhook') {
      const src = config.source.mode === 'webhook' ? config.source.webhook : config.source.http;
      const origin = C.getOrigin(src.url);
      if (origin) origins.add(origin);
    }
    if (config.iframe.allowPattern) {
      const m = /^(\*|https?):\/\/([^/]+)/.exec(config.iframe.allowPattern);
      if (m && m[2] !== '*') origins.add((m[1] === '*' ? 'https' : m[1]) + '://' + m[2]);
    }
    return Array.from(origins);
  }

  chrome.runtime.onInstalled.addListener(async (details) => {
    const existing = await chrome.storage.local.get(C.STORAGE_KEYS.CONFIG);
    if (!existing[C.STORAGE_KEYS.CONFIG]) {
      await chrome.storage.local.set({ [C.STORAGE_KEYS.CONFIG]: C.cloneDefaults() });
    }
    await log('info', '扩展已' + (details.reason === 'update' ? '更新' : '安装') + '，请先在弹窗配置站点白名单与验证码来源');
  });

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return false;

    (async () => {
      try {
        switch (msg.type) {
          case 'GET_CONFIG': {
            sendResponse({ ok: true, config: await getConfig() });
            return;
          }
          case 'SAVE_CONFIG': {
            const config = C.mergeConfig(msg.config);
            await chrome.storage.local.set({ [C.STORAGE_KEYS.CONFIG]: config });
            const origins = collectRequiredOrigins(config);
            sendResponse({ ok: true, requiredOrigins: origins });
            return;
          }
          case 'GET_LOGS': {
            const data = await chrome.storage.local.get(C.STORAGE_KEYS.LOGS);
            sendResponse({ ok: true, logs: Array.isArray(data[C.STORAGE_KEYS.LOGS]) ? data[C.STORAGE_KEYS.LOGS] : [] });
            return;
          }
          case 'CLEAR_LOGS': {
            await chrome.storage.local.set({ [C.STORAGE_KEYS.LOGS]: [] });
            sendResponse({ ok: true });
            return;
          }
          case 'REPORT_LOG': {
            await log(msg.level, msg.message, msg.site || '');
            sendResponse({ ok: true });
            return;
          }
          case 'SET_BADGE': {
            setBadge(msg.status);
            sendResponse({ ok: true });
            return;
          }
          case 'CHECK_FRAME_ALLOWED': {
            const config = await getConfig();
            sendResponse(verifyAllowed(sender, msg.frameUrl, config));
            return;
          }
          case 'ACQUIRE_FILL_LOCK': {
            const tabId = sender && sender.tab ? sender.tab.id : -1;
            const lock = acquireFillLock(tabId);
            sendResponse(Object.assign({ ok: lock.ok }, lock.ok ? { token: lock.token } : { silent: true }));
            return;
          }
          case 'RELEASE_FILL_LOCK': {
            const tabId = sender && sender.tab ? sender.tab.id : -1;
            releaseFillLock(tabId, msg.token);
            sendResponse({ ok: true });
            return;
          }
          case 'GET_CODE':
          case 'TEST_SOURCE': {
            const config = await getConfig();
            const check = verifyAllowed(sender, msg.frameUrl, config,
              msg.type === 'TEST_SOURCE' ? msg.tabUrl : '');
            if (!check.ok) {
              await log('warn', check.error, check.tabUrl || msg.frameUrl || '');
              sendResponse(check);
              return;
            }
            const site = {
              url: check.tabUrl,
              origin: C.getOrigin(check.tabUrl),
              title: (sender.tab && sender.tab.title) || '',
              pathname: (() => { try { return new URL(check.tabUrl).pathname; } catch (e) { return '/'; } })()
            };
            const res = await acquireCode(config, true === msg.forceRefresh, site);
            if (res.ok) {
              await log(msg.type === 'TEST_SOURCE' ? 'info' : 'success',
                (msg.type === 'TEST_SOURCE' ? '测试取码成功' : '取码成功') +
                '（长度 ' + res.code.length + '，来源 ' + res.source + '）', check.tabUrl);
            } else {
              await log('error', '取码失败：' + res.error, check.tabUrl);
              setBadge('error');
            }
            sendResponse(res);
            return;
          }
          default: {
            sendResponse({ ok: false, error: '未知消息类型：' + msg.type });
          }
        }
      } catch (err) {
        const error = '后台处理异常：' + (err && err.message ? err.message : String(err));
        await log('error', error);
        sendResponse({ ok: false, error });
      }
    })();
    return true; // 保持消息通道，等待异步响应
  });
})();
