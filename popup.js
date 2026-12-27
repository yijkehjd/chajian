/**
 * popup.js - 配置面板逻辑
 * ---------------------------------------------------------------
 * 负责白名单管理、来源配置、行为开关、按需主机权限请求、触发填入与日志展示。
 * 所有配置保存在 chrome.storage.local；点击“保存并授权”时才请求对应域名权限。
 */
(function () {
  'use strict';
  const C = globalThis.OtpConfig;
  const $ = (id) => document.getElementById(id);
  const state = { config: C.cloneDefaults(), tab: null, logs: [] };

  function banner(text, type) {
    const el = $('banner');
    el.textContent = text;
    el.className = 'banner ' + (type || 'info');
  }
  function clearBanner() { $('banner').className = 'banner hidden'; }

  function send(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (resp) => {
          if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
          else resolve(resp || { ok: false, error: '后台无响应' });
        });
      } catch (e) { resolve({ ok: false, error: e.message }); }
    });
  }

  function tabMessage(msg, frameId) {
    if (!state.tab || typeof state.tab.id !== 'number') {
      return Promise.resolve({ ok: false, error: '未检测到可用标签页' });
    }
    return new Promise((resolve) => {
      const options = typeof frameId === 'number' ? { frameId } : undefined;
      try {
        chrome.tabs.sendMessage(state.tab.id, msg, options, (resp) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message, noReceiver: true });
          } else {
            resolve(resp || { ok: false, error: '页面内容脚本无响应' });
          }
        });
      } catch (e) { resolve({ ok: false, error: e.message }); }
    });
  }

  function renderWhitelist() {
    const list = $('whitelist');
    list.textContent = '';
    $('wlCount').textContent = String(state.config.whitelist.length);
    state.config.whitelist.forEach((pattern, index) => {
      const li = document.createElement('li');
      const span = document.createElement('span');
      span.textContent = pattern;
      span.title = pattern;
      const del = document.createElement('button');
      del.type = 'button';
      del.textContent = '×';
      del.title = '删除';
      del.dataset.index = String(index);
      li.appendChild(span);
      li.appendChild(del);
      list.appendChild(li);
    });
  }

  function renderSourceFields() {
    const mode = $('sourceMode').value;
    $('httpFields').classList.toggle('hidden', mode !== 'http');
    $('webhookFields').classList.toggle('hidden', mode !== 'webhook');
    $('manualFields').classList.toggle('hidden', mode !== 'manual');
    $('httpBodyWrap').classList.toggle('hidden', $('httpMethod').value !== 'POST');
    $('webhookBodyWrap').classList.toggle('hidden', $('webhookMethod').value !== 'POST');
  }

  function renderBehaviorFields() {
    $('submitSelector').classList.toggle('hidden', !$('autoSubmit').checked);
    $('ocrFields').classList.toggle('hidden', !$('ocrEnabled').checked);
    $('ocrFill').classList.toggle('hidden', !$('ocrEnabled').checked);
  }

  function renderLogs() {
    const box = $('logs');
    box.textContent = '';
    if (!state.logs.length) {
      const empty = document.createElement('div');
      empty.className = 'log-empty';
      empty.textContent = '暂无日志';
      box.appendChild(empty);
      return;
    }
    for (const item of state.logs.slice(0, 50)) {
      const row = document.createElement('div');
      row.className = 'log-item';
      const time = document.createElement('span');
      time.className = 'log-time';
      time.textContent = C.formatTime(item.ts);
      const level = document.createElement('span');
      level.className = 'log-level ' + (item.level || 'info');
      level.textContent = ({ success: '成功', warn: '警告', error: '错误', info: '信息' })[item.level] || '信息';
      const msg = document.createElement('span');
      msg.textContent = item.message || '';
      row.appendChild(time);
      row.appendChild(level);
      row.appendChild(msg);
      box.appendChild(row);
    }
  }

  async function refreshLogs() {
    const res = await send({ type: 'GET_LOGS' });
    state.logs = res.ok ? res.logs : [];
    renderLogs();
  }

  function updateSiteStatus() {
    const url = state.tab && state.tab.url;
    const el = $('siteStatus');
    if (!url || !/^https?:/i.test(url)) {
      $('currentSite').textContent = '未检测到网页标签页';
      el.textContent = '当前页不可用';
      el.className = 'pill muted';
      return;
    }
    try { $('currentSite').textContent = new URL(url).host; }
    catch (e) { $('currentSite').textContent = ''; }
    if (C.isUrlAllowed(url, state.config.whitelist)) {
      el.textContent = '已授权';
      el.className = 'pill ok';
    } else {
      el.textContent = '未授权';
      el.className = 'pill warn';
    }
  }

  function headersToText(headers) {
    const obj = {};
    if (Array.isArray(headers)) {
      for (const item of headers) if (item && item.name) obj[item.name] = item.value;
    } else if (headers && typeof headers === 'object') {
      Object.assign(obj, headers);
    }
    return Object.keys(obj).length ? JSON.stringify(obj, null, 2) : '';
  }

  function fillSource(prefix, src) {
    $(prefix + 'Url').value = src.url || '';
    $(prefix + 'Method').value = src.method || 'GET';
    $(prefix + 'Headers').value = headersToText(src.headers);
    $(prefix + 'BodyTemplate').value = src.bodyTemplate || '';
    $(prefix + 'CodePath').value = src.codePath || 'code';
    $(prefix + 'Timeout').value = src.timeoutMs || 8000;
    $(prefix + 'Retries').value = src.retries || 0;
    $(prefix + 'RetryDelay').value = src.retryDelayMs || 800;
    $(prefix + 'CacheTtl').value = src.cacheTtlMs || 60000;
  }

  function syncFormFromConfig(cfg) {
    $('sourceMode').value = cfg.source.mode;
    fillSource('http', cfg.source.http);
    fillSource('webhook', cfg.source.webhook);
    $('manualCode').value = cfg.source.manualCode || '';
    $('manualSelectorEnabled').checked = !!cfg.selector.manualEnabled;
    $('manualSelector').value = cfg.selector.manualCss || '';
    $('autoFill').checked = !!cfg.behavior.autoFill;
    $('autoFocus').checked = !!cfg.behavior.autoFocus;
    $('autoSubmit').checked = !!cfg.behavior.autoSubmit;
    $('submitSelector').value = cfg.behavior.submitSelector || '';
    $('notify').checked = !!cfg.behavior.notify;
    const radio = document.querySelector('input[name="trigger"][value="' + cfg.behavior.trigger + '"]');
    if (radio) radio.checked = true;
    $('iframeEnabled').checked = !!cfg.iframe.enabled;
    $('iframeAllowPattern').value = cfg.iframe.allowPattern || '';
    $('ocrEnabled').checked = !!cfg.optionalOcr.enabled;
    $('ocrImageSelector').value = cfg.optionalOcr.imageSelector || '';
    renderSourceFields();
    renderBehaviorFields();
    renderWhitelist();
    updateSiteStatus();
  }

  function validateSelector(selector) {
    try { document.querySelector(selector); }
    catch (e) { throw new Error('CSS 选择器语法无效：' + e.message); }
  }

  function collectFormIntoConfig() {
    const cfg = C.cloneDefaults();
    cfg.whitelist = state.config.whitelist.slice();
    cfg.source.mode = $('sourceMode').value;
    for (const prefix of ['http', 'webhook']) {
      const url = $(prefix + 'Url').value.trim();
      if (url) {
        const check = C.validateHttpUrl(url);
        if (!check.ok) throw new Error((prefix === 'http' ? 'HTTP 接口' : 'Webhook') + '地址无效：' + check.error);
      }
      cfg.source[prefix] = {
        url,
        method: $(prefix + 'Method').value,
        headers: C.parseHeadersJson($(prefix + 'Headers').value),
        bodyTemplate: $(prefix + 'BodyTemplate').value.trim(),
        codePath: $(prefix + 'CodePath').value.trim(),
        timeoutMs: C.clampNumber($(prefix + 'Timeout').value, 1000, 30000, 8000),
        retries: Math.floor(C.clampNumber($(prefix + 'Retries').value, 0, 3, 1)),
        retryDelayMs: C.clampNumber($(prefix + 'RetryDelay').value, 100, 5000, 800),
        cacheTtlMs: C.clampNumber($(prefix + 'CacheTtl').value, 0, 600000, 60000)
      };
    }
    cfg.source.manualCode = $('manualCode').value.trim();
    cfg.selector.manualEnabled = $('manualSelectorEnabled').checked;
    cfg.selector.manualCss = $('manualSelector').value.trim();
    if (cfg.selector.manualEnabled) {
      if (!cfg.selector.manualCss) throw new Error('已开启手动选择器，请填写 CSS 选择器');
      validateSelector(cfg.selector.manualCss);
    }
    cfg.behavior.autoFill = $('autoFill').checked;
    cfg.behavior.autoFocus = $('autoFocus').checked;
    cfg.behavior.autoSubmit = $('autoSubmit').checked;
    cfg.behavior.submitSelector = $('submitSelector').value.trim();
    if (cfg.behavior.autoSubmit && cfg.behavior.submitSelector) validateSelector(cfg.behavior.submitSelector);
    cfg.behavior.notify = $('notify').checked;
    const checked = document.querySelector('input[name="trigger"]:checked');
    cfg.behavior.trigger = checked ? checked.value : 'manual';
    cfg.iframe.enabled = $('iframeEnabled').checked;
    cfg.iframe.allowPattern = $('iframeAllowPattern').value.trim();
    if (cfg.iframe.allowPattern) {
      const p = C.parseMatchPattern(cfg.iframe.allowPattern);
      if (!p.ok) throw new Error('iframe 规则无效：' + p.error);
    }
    cfg.optionalOcr.enabled = $('ocrEnabled').checked;
    cfg.optionalOcr.adapter = $('ocrAdapter').value || 'local-digit-template';
    cfg.optionalOcr.imageSelector = $('ocrImageSelector').value.trim();
    if (cfg.optionalOcr.imageSelector) validateSelector(cfg.optionalOcr.imageSelector);
    return cfg;
  }

  /** 仅对当前配置涉及的域名按需申请 host 权限，不做全站授权 */
  async function requestOrigins(cfg) {
    const origins = [];
    const add = (pattern) => {
      if (pattern && !origins.includes(pattern)) origins.push(pattern);
    };
    for (const pattern of cfg.whitelist) {
      const m = /^(\*|https?):\/\/([^/]+)/.exec(pattern);
      if (m && m[2] !== '*') add((m[1] === '*' ? 'https' : m[1]) + '://' + m[2] + '/*');
    }
    if (cfg.source.mode === 'http' || cfg.source.mode === 'webhook') {
      const origin = C.getOrigin(cfg.source[cfg.source.mode].url);
      if (origin) add(origin + '/*');
    }
    if (cfg.iframe.allowPattern) {
      const m = /^(\*|https?):\/\/([^/]+)/.exec(cfg.iframe.allowPattern);
      if (m && m[2] !== '*') add((m[1] === '*' ? 'https' : m[1]) + '://' + m[2] + '/*');
    }
    if (!origins.length || !chrome.permissions || !chrome.permissions.request) return true;
    try {
      return await chrome.permissions.request({ origins });
    } catch (e) {
      return false;
    }
  }

  async function save(options) {
    const opts = options || {};
    try {
      const cfg = collectFormIntoConfig();
      const granted = await requestOrigins(cfg);
      const res = await send({ type: 'SAVE_CONFIG', config: cfg });
      if (!res.ok) throw new Error(res.error || '写入配置失败');
      state.config = cfg;
      renderWhitelist();
      updateSiteStatus();
      if (!opts.silent) {
        banner(granted
          ? '配置已保存，并已按需授权相关域名'
          : '配置已保存，但你未授予域名权限；取码时会给出明确提示',
          granted ? 'success' : 'warn');
      }
      await refreshLogs();
      return true;
    } catch (err) {
      banner('保存失败：' + err.message, 'error');
      return false;
    }
  }

  function addPattern(raw) {
    const normalized = C.normalizePattern(raw);
    if (!normalized) {
      banner('白名单无效：不允许全站通配符，请填写具体域名', 'error');
      return false;
    }
    const compiled = C.parseMatchPattern(normalized);
    if (!compiled.ok) {
      banner('白名单格式错误：' + compiled.error, 'error');
      return false;
    }
    if (state.config.whitelist.length >= C.LIMITS.MAX_WHITELIST) {
      banner('白名单最多 ' + C.LIMITS.MAX_WHITELIST + ' 条', 'warn');
      return false;
    }
    if (state.config.whitelist.includes(normalized)) {
      banner('该域名已在白名单中', 'warn');
      return false;
    }
    state.config.whitelist.push(normalized);
    $('patternInput').value = '';
    return true;
  }

  async function triggerFill(forceRefresh) {
    clearBanner();
    if (!(await save({ silent: true }))) return;
    if (!state.tab || !C.isUrlAllowed(state.tab.url, state.config.whitelist)) {
      banner('当前站点不在白名单中，未执行填入或取码请求', 'warn');
      return;
    }
    const msg = { type: 'FILL_TRIGGER', forceRefresh: !!forceRefresh };
    let res = await tabMessage(msg, 0);
    if (!res.ok && (res.noReceiver || /未找到验证码输入框/.test(res.error || ''))) {
      res = await tabMessage(Object.assign({}, msg, { claimLock: true }));
    }
    if (res.ok) banner(res.message || '验证码已填入', 'success');
    else banner(res.error || '填入失败，请查看最近日志', 'error');
    await refreshLogs();
  }

  async function testSource() {
    clearBanner();
    if (!(await save({ silent: true }))) return;
    if (!state.tab || !C.isUrlAllowed(state.tab.url, state.config.whitelist)) {
      banner('请先将当前站点加入白名单后再测试取码', 'warn');
      return;
    }
    const res = await send({ type: 'TEST_SOURCE', forceRefresh: true, frameUrl: state.tab.url, tabUrl: state.tab.url });
    if (res.ok) {
      banner('测试取码成功：已获取 ' + res.code.length + ' 位验证码（来源 ' + res.source + '，已缓存供填入复用）', 'success');
    } else {
      banner('测试取码失败：' + res.error, 'error');
    }
    await refreshLogs();
  }

  async function ocrFill() {
    clearBanner();
    if (!(await save({ silent: true }))) return;
    if (!state.tab || !C.isUrlAllowed(state.tab.url, state.config.whitelist)) {
      banner('当前站点不在白名单中，未执行 OCR', 'warn');
      return;
    }
    const res = await tabMessage({ type: 'OCR_FILL' }, 0);
    if (res.ok) banner(res.message || '本地 OCR 已填入', 'success');
    else banner(res.error || 'OCR 识别失败，请查看最近日志', 'error');
    await refreshLogs();
  }

  function initAdapterOptions() {
    const select = $('ocrAdapter');
    const adapters = globalThis.OtpOcrAdapter ? globalThis.OtpOcrAdapter.list() : [];
    for (const item of adapters) {
      const option = document.createElement('option');
      option.value = item.id;
      option.textContent = item.label;
      select.appendChild(option);
    }
    if (!adapters.length) {
      const option = document.createElement('option');
      option.value = 'local-digit-template';
      option.textContent = '本地模板（未加载）';
      select.appendChild(option);
    }
  }

  async function init() {
    initAdapterOptions();
    const [cfgRes, tabs] = await Promise.all([
      send({ type: 'GET_CONFIG' }),
      chrome.tabs.query({ active: true, currentWindow: true })
    ]);
    state.tab = tabs && tabs[0] ? tabs[0] : null;
    state.config = cfgRes.ok ? C.mergeConfig(cfgRes.config) : C.cloneDefaults();
    syncFormFromConfig(state.config);
    await refreshLogs();

    $('addPattern').addEventListener('click', async () => {
      clearBanner();
      if (addPattern($('patternInput').value)) await save({ silent: true });
    });
    $('patternInput').addEventListener('keydown', async (e) => {
      if (e.key === 'Enter') {
        clearBanner();
        if (addPattern($('patternInput').value)) await save({ silent: true });
      }
    });
    $('whitelist').addEventListener('click', async (e) => {
      if (e.target && e.target.tagName === 'BUTTON') {
        const index = Number(e.target.dataset.index);
        if (Number.isInteger(index)) {
          state.config.whitelist.splice(index, 1);
          await save({ silent: true });
        }
      }
    });
    $('addCurrent').addEventListener('click', async () => {
      clearBanner();
      const url = state.tab && state.tab.url;
      if (!url || !/^https?:/i.test(url)) { banner('当前标签页不是可授权的 http(s) 页面', 'warn'); return; }
      const origin = C.getOrigin(url);
      if (addPattern(origin + '/*')) await save({ silent: true });
    });
    for (const id of ['sourceMode', 'httpMethod', 'webhookMethod']) {
      $(id).addEventListener('change', renderSourceFields);
    }
    for (const id of ['autoSubmit', 'ocrEnabled']) {
      $(id).addEventListener('change', renderBehaviorFields);
    }
    $('saveConfig').addEventListener('click', () => { clearBanner(); save(); });
    $('fillNow').addEventListener('click', () => triggerFill(false));
    $('refreshFill').addEventListener('click', () => triggerFill(true));
    $('testSource').addEventListener('click', testSource);
    $('ocrFill').addEventListener('click', ocrFill);
    $('clearLogs').addEventListener('click', async () => {
      await send({ type: 'CLEAR_LOGS' });
      await refreshLogs();
    });
  }

  init();
})();
