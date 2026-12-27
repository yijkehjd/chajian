/**
 * ocr-adapter.js - 可选增强：本地简单图形验证码识别适配层
 * ---------------------------------------------------------------
 * 默认关闭，仅当用户显式启用并点击“OCR 识别并填入”时调用。
 * 提供 OtpOcrAdapter.register(name, adapter) 供替换为自有本地识别实现，
 * 不绑定任何付费服务、不依赖外网 CDN。
 * 内置 local-digit-template 为纯本地模板匹配，仅适用于清晰、无干扰的纯数字简单图片；
 * 不实现滑块、点选、行为验证、reCAPTCHA / Turnstile 等反自动化机制绕过。
 */
(function (root) {
  'use strict';

  /** 5x7 数字点阵模板（二值化后用于交并比匹配） */
  const DIGIT_TEMPLATES = Object.freeze({
    '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
    '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
    '2': ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
    '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
    '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
    '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
    '6': ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
    '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
    '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
    '9': ['01110', '10001', '10001', '01111', '00001', '00010', '01100']
  });

  const registry = Object.create(null);

  function register(name, adapter) {
    if (!name || !adapter || typeof adapter.recognize !== 'function') {
      throw new Error('识别适配层需提供 recognize(payload, options) 方法');
    }
    registry[String(name)] = adapter;
  }

  function list() {
    return Object.keys(registry).map((id) => ({ id, label: registry[id].label || id }));
  }

  async function recognize(name, payload, options) {
    const adapter = registry[String(name || '')];
    if (!adapter) return { ok: false, error: '未注册的识别适配层：' + name };
    try {
      return await adapter.recognize(payload, options || {});
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  }

  function otsuThreshold(gray) {
    const hist = new Array(256).fill(0);
    for (let i = 0; i < gray.length; i++) hist[gray[i]]++;
    const total = gray.length;
    let sum = 0;
    for (let t = 0; t < 256; t++) sum += t * hist[t];
    let sumB = 0, weightB = 0, best = -1, threshold = 128;
    for (let t = 0; t < 256; t++) {
      weightB += hist[t];
      if (!weightB) continue;
      const weightF = total - weightB;
      if (!weightF) break;
      sumB += t * hist[t];
      const meanB = sumB / weightB;
      const meanF = (sum - sumB) / weightF;
      const between = weightB * weightF * (meanB - meanF) * (meanB - meanF);
      if (between > best) { best = between; threshold = t; }
    }
    return threshold;
  }

  /** 将字符外接框重采样为 gw x gh 二值网格 */
  function bitmapToGrid(ink, w, h, x0, x1, y0, y1, gw, gh) {
    const grid = new Uint8Array(gw * gh);
    const spanX = x1 - x0 + 1;
    const spanY = y1 - y0 + 1;
    for (let gy = 0; gy < gh; gy++) {
      const ya = y0 + (gy * spanY) / gh;
      const yb = y0 + ((gy + 1) * spanY) / gh;
      for (let gx = 0; gx < gw; gx++) {
        const xa = x0 + (gx * spanX) / gw;
        const xb = x0 + ((gx + 1) * spanX) / gw;
        let count = 0, total = 0;
        for (let y = Math.floor(ya); y < Math.ceil(yb); y++) {
          for (let x = Math.floor(xa); x < Math.ceil(xb); x++) {
            if (x < 0 || y < 0 || x >= w || y >= h) continue;
            total++;
            count += ink[y * w + x];
          }
        }
        grid[gy * gw + gx] = total > 0 && count * 2 >= total ? 1 : 0;
      }
    }
    return grid;
  }

  function toPoints(grid, gw, gh, ox, oy, stride) {
    const points = new Set();
    for (let y = 0; y < gh; y++) {
      for (let x = 0; x < gw; x++) {
        if (grid[y * gw + x]) points.add((y + oy) * stride + (x + ox));
      }
    }
    return points;
  }

  function iou(a, b) {
    let inter = 0;
    for (const p of a) if (b.has(p)) inter++;
    return inter / (a.size + b.size - inter || 1);
  }

  function bestDigit(grid) {
    const stride = 11;
    let bestChar = '', bestScore = 0;
    for (const [digit, rows] of Object.entries(DIGIT_TEMPLATES)) {
      const tpl = new Uint8Array(35);
      for (let y = 0; y < 7; y++) for (let x = 0; x < 5; x++) tpl[y * 5 + x] = rows[y][x] === '1' ? 1 : 0;
      const tplPoints = toPoints(tpl, 5, 7, 3, 2, stride);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const gridPoints = toPoints(grid, 5, 7, 3 + dx, 2 + dy, stride);
          const score = iou(gridPoints, tplPoints);
          if (score > bestScore) { bestScore = score; bestChar = digit; }
        }
      }
    }
    return { digit: bestChar, score: bestScore };
  }

  register('local-digit-template', {
    id: 'local-digit-template',
    label: '内置本地数字模板（无需联网）',
    async recognize(payload, options) {
      const opts = options || {};
      const minConfidence = typeof opts.minConfidence === 'number' ? opts.minConfidence : 0.5;
      let ctx, w, h;
      try {
        if (payload instanceof HTMLCanvasElement) {
          w = payload.width; h = payload.height;
          ctx = payload.getContext('2d', { willReadFrequently: true });
        } else if (payload instanceof HTMLImageElement) {
          if (!payload.complete) {
            await new Promise((resolve, reject) => {
              payload.addEventListener('load', resolve, { once: true });
              payload.addEventListener('error', () => reject(new Error('图片加载失败')), { once: true });
            });
          }
          w = payload.naturalWidth || payload.width;
          h = payload.naturalHeight || payload.height;
          const canvas = document.createElement('canvas');
          canvas.width = w; canvas.height = h;
          ctx = canvas.getContext('2d', { willReadFrequently: true });
          ctx.drawImage(payload, 0, 0, w, h);
        } else if (payload && payload.data && payload.width && payload.height) {
          w = payload.width; h = payload.height;
          const canvas = document.createElement('canvas');
          canvas.width = w; canvas.height = h;
          ctx = canvas.getContext('2d', { willReadFrequently: true });
          ctx.putImageData(payload, 0, 0);
        } else {
          return { ok: false, error: '不支持的图片输入类型' };
        }
        if (!w || !h || w > 2000 || h > 2000) return { ok: false, error: '图片尺寸无效或过大' };
        const imageData = ctx.getImageData(0, 0, w, h);
        const data = imageData.data;
        const gray = new Uint8Array(w * h);
        for (let i = 0; i < w * h; i++) {
          const p = i * 4;
          gray[i] = Math.round(0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]);
        }
        const threshold = otsuThreshold(gray);
        let dark = 0;
        for (let i = 0; i < gray.length; i++) if (gray[i] < threshold) dark++;
        const inverted = dark > gray.length / 2;
        const ink = new Uint8Array(w * h);
        for (let i = 0; i < gray.length; i++) {
          ink[i] = (inverted ? gray[i] > threshold : gray[i] < threshold) ? 1 : 0;
        }
        const colInk = new Int32Array(w);
        for (let x = 0; x < w; x++) for (let y = 0; y < h; y++) colInk[x] += ink[y * w + x];
        const rawSegments = [];
        let start = -1;
        for (let x = 0; x < w; x++) {
          if (colInk[x] > 0) { if (start < 0) start = x; }
          else if (start >= 0) { rawSegments.push([start, x - 1]); start = -1; }
        }
        if (start >= 0) rawSegments.push([start, w - 1]);
        // 合并 1 像素断裂，过滤噪点
        const segments = [];
        for (const seg of rawSegments) {
          const prev = segments[segments.length - 1];
          if (prev && seg[0] - prev[1] <= 2) prev[1] = seg[1];
          else segments.push([seg[0], seg[1]]);
        }
        const digits = [];
        let confidenceSum = 0;
        for (const [x0, x1] of segments) {
          if (x1 - x0 + 1 < 2) continue;
          let y0 = h, y1 = -1, inkCount = 0;
          for (let y = 0; y < h; y++) {
            for (let x = x0; x <= x1; x++) {
              if (ink[y * w + x]) { inkCount++; if (y < y0) y0 = y; if (y > y1) y1 = y; }
            }
          }
          if (inkCount < 4 || y1 - y0 + 1 < 4) continue;
          const grid = bitmapToGrid(ink, w, h, x0, x1, y0, y1, 5, 7);
          const guess = bestDigit(grid);
          if (guess.score < minConfidence) {
            return { ok: false, error: '本地识别置信度不足（' + Math.round(guess.score * 100) + '%），请手动输入或替换识别适配层' };
          }
          digits.push(guess.digit);
          confidenceSum += guess.score;
        }
        if (!digits.length) return { ok: false, error: '未从图片中分离出有效字符，请检查图片是否为清晰纯数字' };
        return { ok: true, code: digits.join(''), confidence: confidenceSum / digits.length };
      } catch (err) {
        if (err && err.name === 'SecurityError') {
          return { ok: false, error: '跨域图片无法在本地读取像素，请使用同源验证码图片' };
        }
        return { ok: false, error: err && err.message ? err.message : String(err) };
      }
    }
  });

  root.OtpOcrAdapter = { register, recognize, list };
})(globalThis);
