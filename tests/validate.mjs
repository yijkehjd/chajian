/** 云端校验脚本：检查清单、JS 语法、白名单匹配与验证码解析工具 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const assert = (cond, message) => { if (!cond) throw new Error('断言失败：' + message); };

// 1. 清单校验
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
assert(manifest.manifest_version === 3, 'manifest_version 必须为 3');
assert(!('side_panel' in manifest) && !('tab_groups' in manifest), '不得声明 360 支持不完整的 API');
assert(manifest.permissions.every((p) => ['storage', 'activeTab', 'tabs'].includes(p)), 'permissions 超出最小范围');
assert(Array.isArray(manifest.host_permissions) && manifest.host_permissions.length === 0, 'host_permissions 应为空');
for (const file of ['popup.html', 'popup.css', 'popup.js', 'content.js', 'background.js', 'config.js', 'ocr-adapter.js', 'README.md']) {
  assert(fs.existsSync(path.join(root, file)), '缺少文件 ' + file);
}
for (const size of [16, 48, 128]) {
  const buf = fs.readFileSync(path.join(root, 'icons', 'icon' + size + '.png'));
  assert(buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), '图标 PNG 签名无效：' + size);
}

// 2. 所有 JS 文件语法检查
for (const file of ['config.js', 'background.js', 'content.js', 'popup.js', 'ocr-adapter.js']) {
  execFileSync(process.execPath, ['--check', path.join(root, file)], { stdio: 'pipe' });
}

// 3. 加载 config.js 并验证核心工具函数
const sandbox = { URL, console, setTimeout, clearTimeout, chrome: undefined };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(root, 'config.js'), 'utf8'), sandbox);
const C = sandbox.OtpConfig;
assert(C, 'OtpConfig 未导出');

const wl = ['https://your-domain.com/*', 'https://*.corp.example.com:8443/login*'];
assert(C.isUrlAllowed('https://your-domain.com/login', wl), '白名单基础匹配失败');
assert(C.isUrlAllowed('https://a.corp.example.com:8443/login?x=1', wl), '子域名+端口匹配失败');
assert(!C.isUrlAllowed('https://evil-your-domain.com/login', wl), '错误放行相似域名');
assert(!C.isUrlAllowed('https://other.com/', wl), '错误放行非白名单站点');
assert(C.parseMatchPattern('<all_urls>').ok === false, '不应允许全站通配');
assert(C.normalizePattern('your-domain.com') === 'https://your-domain.com/*', '规范化失败');
assert(C.extractCode({ code: '123456' }, 'code') === '123456', 'JSON 字段解析失败');
assert(C.extractCode({ data: { otp: '654321' } }, '') === '654321', '常见字段递归解析失败');
assert(C.extractCode('987654', '') === '987654', '纯文本解析失败');
assert(C.extractCode({ data: { code: '111111' } }, 'data.code') === '111111', '嵌套路径解析失败');
assert(C.sanitizeHeaders({ Cookie: 'a=b', 'X-Token': 't' }).Cookie === undefined, '未过滤 Cookie 头');
assert(C.renderTemplate('{"site":"{{origin}}"}', { origin: 'https://a.com' }) === '{"site":"https://a.com"}', '模板转义失败');

// 4. 不得引用外网 CDN
const html = fs.readFileSync(path.join(root, 'popup.html'), 'utf8');
assert(!/<(script|link)[^>]+(src|href)\s*=\s*["']https?:/i.test(html), 'popup.html 存在外网资源引用');

console.log('OK: 全部校验通过');
