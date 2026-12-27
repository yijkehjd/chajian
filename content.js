/**
 * content.js - 页面内容脚本（隔离世界）
 * ---------------------------------------------------------------
 * 执行顺序：读取本地配置 -> 白名单闸门（不通过则立即退出，不碰 DOM、不请求验证码）
 *          -> 注册消息监听 / 自动观察器 -> 定位输入框 -> 原生 setter 填入 -> 派发事件。
 * 支持 iframe（manifest all_frames:true），iframe 需同时通过自身 URL 与顶层标签页校验。
 */
(function () {
  'use strict';
  const C = globalThis.OtpConfig;
  if (!C) return;

  const IS_TOP = window === window.top;
  let config = null;
  let allowed = false;
  let observer = null;
  let observerTimer = null;
  let messageBound = false;
  const filled = new WeakSet();
  const failedAttempts = new WeakMap();

  function send(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (resp) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
          } else {
            resolve(resp || { ok: false, error: '扩展后台无响应' });
          }
        });
      } catch (err) {
        resolve({ ok: false, error: err && err.message ? err.message : String(err) });
      }
    });
  }

  function reportLog(level, message) {
    send({ type: 'REPORT_LOG', level, message, site: location.href }).catch(() => {});
  }

  /** 只允许绑定一次业务消息监听；非白名单页面不会走到这里 */
  function bindMessageListener() {
    if (messageBound) return;
    messageBound = true;
    chrome.runtime.onMessage.addListener((msg, sender, respond) => {
      if (!allowed || !msg) return false;
      if (msg.type === 'FILL_TRIGGER') {
        fillFlow({ forceRefresh: !!msg.forceRefresh, claimLock: !!msg.claimLock }).then(respond);
        return true;
      }
      if (msg.type === 'OCR_FILL') {
        handleOcrFill().then(respond);
        return true;
      }
      return false;
    });
  }

  function stopAutoWatch() {
    if (observerTimer) { clearTimeout(observerTimer); observerTimer = null; }
    if (observer) { observer.disconnect(); observer = null; }
  }

  async function applyConfig() {
    let data;
    try {
      data = await chrome.storage.local.get(C.STORAGE_KEYS.CONFIG);
    } catch (e) {
      return; // 扩展上下文已销毁
    }
    const nextConfig = C.mergeConfig(data[C.STORAGE_KEYS.CONFIG]);

    // ===== 第一道白名单闸门：非白名单页面不注册业务监听、不修改 DOM、不请求验证码 =====
    let nextAllowed = C.isUrlAllowed(location.href, nextConfig.whitelist);
    if (nextAllowed && !IS_TOP) {
      if (!nextConfig.iframe.enabled) {
        nextAllowed = false;
      } else if (nextConfig.iframe.allowPattern) {
        const compiled = C.parseMatchPattern(nextConfig.iframe.allowPattern);
        nextAllowed = !!(compiled.ok && compiled.regex.test(location.href));
      } else if (!C.isUrlAllowed(location.href, nextConfig.whitelist)) {
        nextAllowed = false;
      }
      if (nextAllowed) {
        const topCheck = await send({ type: 'CHECK_FRAME_ALLOWED', frameUrl: location.href });
        nextAllowed = !!topCheck.ok;
      }
    }
    config = nextConfig;
    allowed = nextAllowed;
    if (!allowed) {
      stopAutoWatch();
      return;
    }
    bindMessageListener();
    if (config.behavior.autoFill && config.behavior.trigger === 'auto') startAutoWatch();
    else stopAutoWatch();
  }

  function init() {
    // 仅监听扩展内部配置变更，不触碰页面 DOM、不发起验证码请求
    if (chrome.storage && chrome.storage.onChanged && chrome.storage.onChanged.addListener) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (changes && changes[C.STORAGE_KEYS.CONFIG] && (!area || area === 'local')) {
          applyConfig();
        }
      });
    }
    applyConfig();
  }

  function isVisible(el) {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
  }

  function isOtpInput(el) {
    if (!(el instanceof HTMLInputElement)) return false;
    const type = String(el.type || 'text').toLowerCase();
    if (!['text', 'tel', 'number', 'password', 'search', ''].includes(type)) return false;
    if (el.disabled || el.readOnly) return false;
    return isVisible(el);
  }

  /** 识别邻近的简单图形验证码图片，避免把短信验证码误填进图形验证码输入框 */
  function looksLikeImageCaptcha(el) {
    const scope = el.closest('form') || el.parentElement || document.body;
    const imgs = scope.querySelectorAll('img');
    for (const img of imgs) {
      const rect = img.getBoundingClientRect();
      if (rect.width > 260 || rect.height > 120 || rect.width < 20 || rect.height < 16) continue;
      const hint = ((img.id || '') + ' ' + (img.className || '') + ' ' +
        (img.getAttribute('alt') || '') + ' ' + (img.getAttribute('src') || ''));
      if (/captcha|verify|vcode|checkcode|validate|验证码/i.test(hint)) return true;
    }
    return false;
  }

  function findLabelText(el) {
    const parts = [];
    if (el.id) {
      try {
        const labels = document.querySelectorAll('label[for="' + CSS.escape(el.id) + '"]');
        for (const label of labels) parts.push(label.textContent || '');
      } catch (e) { /* 忽略异常 id */ }
    }
    const parentLabel = el.closest('label');
    if (parentLabel) parts.push(parentLabel.textContent || '');
    const container = el.parentElement ? el.parentElement.parentElement : null;
    if (container && container.children.length <= 8) parts.push(container.textContent || '');
    return parts.join(' ').slice(0, 200);
  }

  /** 按 name/id/placeholder/type/autocomplete/maxlength/label 等特征综合打分 */
  function scoreInput(el) {
    const name = el.name || '';
    const id = el.id || '';
    const placeholder = el.placeholder || '';
    const autocomplete = String(el.getAttribute('autocomplete') || '').toLowerCase();
    const inputmode = String(el.getAttribute('inputmode') || '').toLowerCase();
    const pattern = String(el.getAttribute('pattern') || '');
    const attrs = Array.from(el.attributes || []).map((a) => a.name + '=' + a.value).join(' ');
    const labelText = findLabelText(el);
    const identity = name + ' ' + id;
    const context = identity + ' ' + placeholder + ' ' + labelText;
    const isCaptchaField = /captcha|验证码|校验码/i.test(context);
    const isSmsField = /(otp|sms|短信|动态码|一次性)/i.test(context);

    let score = 0;
    const reasons = [];
    if (autocomplete === 'one-time-code') { score += 70; reasons.push('autocomplete=one-time-code'); }
    if (/验证码|校验码|动态码|短信码|一次性密码/i.test(placeholder)) { score += 45; reasons.push('placeholder 特征'); }
    if (/(otp|sms_?code|verify_?code|verification_?code|vcode|captcha|check_?code|auth_?code|dynamic_?code)/i.test(identity)) {
      score += 40; reasons.push('name/id 强特征');
    } else if (/(^|[^a-z])code([^a-z]|$)/i.test(identity)) {
      score += 15; reasons.push('name/id 通用 code');
    }
    if (/(^|[^a-z])(otp|verification|verify|code)([^a-z]|$)/i.test(placeholder)) {
      score += 25; reasons.push('placeholder 英文特征');
    }
    if (/验证码|校验码|动态码|短信码|OTP|Verification/i.test(labelText)) {
      score += 25; reasons.push('关联文本');
    }
    if (/data-(otp|code|vcode|verify)/i.test(attrs)) { score += 20; reasons.push('data 属性'); }
    if (inputmode === 'numeric' || pattern.replace(/\\/g, '').includes('[0-9]')) {
      score += 15; reasons.push('数字输入模式');
    }
    const max = parseInt(el.maxLength, 10);
    if (Number.isFinite(max) && max >= 4 && max <= 8) { score += 20; reasons.push('maxlength=' + max); }
    if (el.type === 'tel') { score += 10; reasons.push('type=tel'); }
    if (/短信|sms/i.test(context)) { score += 15; reasons.push('短信场景'); }
    if (looksLikeImageCaptcha(el)) {
      // 明确是配套图形验证码的输入框不应被误降权；仅短信/文本验证码框与图形码同表单时才降权
      if (isCaptchaField && !isSmsField) {
        score += 10; reasons.push('配套图形验证码输入框');
      } else {
        score -= 60; reasons.push('疑似图形验证码（降权）');
      }
    }
    return { score, reasons: reasons.slice(0, 4) };
  }

  function findBestCandidate() {
    if (config.selector.manualEnabled) {
      const selector = String(config.selector.manualCss || '').trim();
      if (selector) {
        try {
          for (const el of document.querySelectorAll(selector)) {
            if (isOtpInput(el)) return { el, score: 999, reasons: ['手动 CSS 选择器'] };
          }
        } catch (err) {
          reportLog('error', '手动 CSS 选择器无效：' + err.message);
        }
      }
    }
    let best = null;
    for (const el of document.querySelectorAll('input')) {
      if (!isOtpInput(el)) continue;
      const result = scoreInput(el);
      if (result.score >= 50 && (!best || result.score > best.score)) {
        best = { el, score: result.score, reasons: result.reasons };
      }
    }
    return best;
  }

  /** 使用 HTMLInputElement.prototype 原生 setter 绕过框架的属性代理，并派发标准事件 */
  function applyValue(el, value) {
    if (config.behavior.autoFocus) {
      try { el.focus({ preventScroll: true }); } catch (e) { el.focus(); }
    }
    const proto = el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && typeof descriptor.set === 'function') {
      descriptor.set.call(el, value);
    } else {
      el.value = value;
    }
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    const lastChar = value.slice(-1) || '0';
    el.dispatchEvent(new KeyboardEvent('keyup', {
      bubbles: true, composed: true, key: lastChar, code: 'Digit' + (/^\d$/.test(lastChar) ? lastChar : '0')
    }));
    filled.add(el);
    if (!config.behavior.autoFocus) el.blur();
  }

  /** 仅在用户显式开启 autoSubmit 时点击白名单页面上的提交按钮 */
  function triggerSubmit(el) {
    let button = null;
    const selector = String(config.behavior.submitSelector || '').trim();
    if (selector) {
      try { button = document.querySelector(selector); } catch (e) { button = null; }
    }
    if (!button) {
      const form = el.closest('form');
      if (form) {
        button = form.querySelector('button[type="submit"], input[type="submit"], button:not([type])');
        if (!button) {
          button = Array.from(form.querySelectorAll('button'))
            .find((b) => /提交|登录|验证|确认|submit|login|verify/i.test((b.textContent || b.value || '')));
        }
      }
    }
    if (!button) {
      const scope = el.closest('div, section') || document.body;
      button = Array.from(scope.querySelectorAll('button'))
        .find((b) => /提交|登录|验证|确认|submit|login|verify/i.test(b.textContent || ''));
    }
    if (button && !button.disabled) {
      button.click();
      return true;
    }
    return false;
  }

  async function fillFlow(options) {
    const opts = options || {};
    if (!allowed) return { ok: false, error: '当前站点未在白名单中' };

    let lockToken = null;
    if (opts.claimLock) {
      const lock = await send({ type: 'ACQUIRE_FILL_LOCK' });
      if (!lock.ok) return { ok: false, error: '当前标签页已有填入任务进行中', silent: true };
      lockToken = lock.token;
    }
    try {
      const candidate = findBestCandidate();
      if (!candidate) {
        const error = '未找到验证码输入框（可在弹窗中开启手动 CSS 选择器）';
        reportLog('warn', error);
        return { ok: false, error };
      }
      const codeRes = await send({
        type: 'GET_CODE',
        forceRefresh: !!opts.forceRefresh,
        frameUrl: location.href
      });
      if (!codeRes.ok) {
        reportLog('error', '获取验证码失败：' + codeRes.error);
        return { ok: false, error: codeRes.error };
      }
      applyValue(candidate.el, codeRes.code);
      let submitted = false;
      if (config.behavior.autoSubmit) submitted = triggerSubmit(candidate.el);
      const message = '验证码已填入（' + codeRes.code.length + ' 位，命中：' +
        candidate.reasons.join('、') + '）' + (submitted ? '，已触发提交' : '');
      reportLog('success', message);
      if (config.behavior.notify) send({ type: 'SET_BADGE', status: 'ok' });
      return { ok: true, message, submitted };
    } finally {
      if (lockToken) send({ type: 'RELEASE_FILL_LOCK', token: lockToken });
    }
  }

  function startAutoWatch() {
    stopAutoWatch();
    const schedule = () => {
      if (observerTimer) clearTimeout(observerTimer);
      observerTimer = setTimeout(() => {
        const candidate = findBestCandidate();
        if (!candidate || filled.has(candidate.el)) return;
        const previous = failedAttempts.get(candidate.el);
        if (previous && Date.now() - previous.ts < 30000) return; // 失败冷却，避免刷屏
        fillFlow({ claimLock: true }).then((res) => {
          if (!res.ok && !res.silent) {
            failedAttempts.set(candidate.el, { ts: Date.now(), error: res.error });
            if (config.behavior.notify) send({ type: 'SET_BADGE', status: 'error' });
          }
        });
      }, 350);
    };
    schedule();
    observer = new MutationObserver(schedule);
    observer.observe(document.documentElement || document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['name', 'id', 'placeholder', 'autocomplete', 'class', 'style']
    });
  }

  /** 可选增强：本地简单图形验证码 OCR（默认关闭，需用户显式启用并点击触发） */
  function findOcrTargetInput(img) {
    let scope = img.parentElement;
    for (let level = 0; level < 3 && scope; level++) {
      const inputs = Array.from(scope.querySelectorAll('input')).filter(isOtpInput);
      const near = inputs.find((el) => !filled.has(el)) || inputs[0];
      if (near) return near;
      scope = scope.parentElement;
    }
    return null;
  }

  async function handleOcrFill() {
    if (!allowed) return { ok: false, error: '当前站点未在白名单中' };
    if (!config.optionalOcr.enabled) return { ok: false, error: '本地 OCR 增强默认关闭，请先在弹窗中启用' };
    const adapter = globalThis.OtpOcrAdapter;
    if (!adapter) return { ok: false, error: '本地 OCR 适配层未加载' };
    const selector = String(config.optionalOcr.imageSelector || '').trim() ||
      'img[src*="captcha"], img[alt*="验证码"], img[class*="captcha"]';
    let img;
    try { img = document.querySelector(selector); }
    catch (err) { return { ok: false, error: '图片选择器无效：' + err.message }; }
    if (!img || !(img instanceof HTMLImageElement)) {
      return { ok: false, error: '未找到图形验证码图片，请检查图片选择器' };
    }
    const result = await adapter.recognize(config.optionalOcr.adapter, img, { minConfidence: 0.5 });
    if (!result.ok) {
      reportLog('error', '本地 OCR 识别失败：' + result.error);
      return result;
    }
    const input = findOcrTargetInput(img);
    if (!input) return { ok: false, error: '未找到图形验证码对应的输入框' };
    applyValue(input, result.code);
    const message = '本地 OCR 已填入（' + result.code.length + ' 位，置信度 ' +
      Math.round(result.confidence * 100) + '%）';
    reportLog('success', message);
    if (config.behavior.notify) send({ type: 'SET_BADGE', status: 'ok' });
    return { ok: true, message, confidence: result.confidence };
  }

  init();
})();
