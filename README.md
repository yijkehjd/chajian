# 授权站点验证码自动填入（360 极速浏览器 X / Chromium MV3）

一个面向**自有系统与明确授权内部业务**的 Manifest V3 浏览器扩展：在用户配置的白名单站点上，从自有 HTTP 接口、邮箱/短信转发 Webhook 或手动输入获取验证码，识别验证码输入框并安全填入，兼容 React / Vue / Angular 表单。

## ⚠️ 合规与使用边界（使用前必读）

- **仅用于自有系统、自有账号或有明确书面授权的内部业务场景**（例如公司 OA、内部测试环境、自有账号登录后的验证码收取）。
- **不针对任何第三方网站做通用破解**，不对第三方站点进行验证码获取或自动化登录。
- **不实现滑块、点选、行为验证、reCAPTCHA / Turnstile 等反自动化机制的绕过**。
- **不内置任何打码平台接口**，不提供批量自动化、群控或撞库能力。
- **不采集、不上传用户密码与 Cookie**：所有取码请求 `credentials: 'omit'`，并禁止配置 `Cookie` / `Set-Cookie` / `Origin` / `Referer` 等请求头。
- 可选增强「本地简单图形验证码 OCR」默认关闭，仅识别清晰、无干扰的**纯数字简单图片**，需用户主动开启并手动点击触发；可替换为自有本地识别适配层。
- 使用者需自行确保所接入的验证码接口符合所在组织的安全规范与授权范围。

## 功能特性

| 能力 | 说明 |
| --- | --- |
| 站点白名单 | 用户在 popup 中添加/删除域名（如 `https://your-domain.com/*`），拒绝 `<all_urls>` 全站通配 |
| 验证码来源 | 自定义 HTTP 接口（GET/POST）、邮箱/短信转发 Webhook、手动输入 |
| 响应解析 | 支持点分字段路径（`code`、`data.code`、`data.codes.0`），留空时自动识别常见字段；超时与重试可配 |
| 一次性验证码保护 | 后台按站点来源隔离缓存最近一次结果（默认 60 秒），避免自动触发或 iframe 重复消费同一个验证码 |
| 输入框定位 | 按 `autocomplete="one-time-code"`、`name`/`id`/`placeholder`/`type`/`maxlength`/关联 label 等特征打分，可手动覆盖 CSS 选择器 |
| 框架兼容 | 使用 `HTMLInputElement.prototype` 原生 value setter，派发 `input`、`change`、`keyup` 事件 |
| 触发方式 | 手动点击按钮 / 页面出现验证码输入框时自动触发，可切换 |
| 行为开关 | 自动填入、自动聚焦、填入后自动提交、通知（工具栏角标 + 日志） |
| iframe 支持 | 顶层标签页与子框架双重白名单校验，同标签页填入互斥锁 |
| 失败可见 | 超时、空验证码、接口报错、无输入框、未授权权限均在弹窗「最近日志」中展示，不静默失败 |
| 可选 OCR | 默认关闭的本地数字模板识别，提供可替换适配层接口 |

## 目录结构

```
.
├── manifest.json             # MV3 清单，仅声明必要权限
├── config.js                 # 集中配置与通用工具（白名单匹配、响应解析、日志）
├── background.js             # Service Worker：取码、超时/重试/缓存、白名单二次校验
├── content.js                # 内容脚本：输入框打分、原生 setter 填入、iframe 与自动触发
├── ocr-adapter.js            # 可选增强：本地 OCR 适配层接口与内置实现
├── popup.html / popup.css / popup.js  # 配置面板
├── icons/                    # icon16.png / icon48.png / icon128.png / icon.svg
├── tools/generate_icons.py   # 纯标准库图标生成器（可复现图标）
├── tests/validate.mjs        # 清单 / 语法 / 工具函数校验脚本
├── tests/cloud-audit.mjs     # 模拟 Chrome MV3 的行为级测试
├── server/                   # 可选：自有系统验证码签发与查询 HTTP 服务（Node.js）
└── README.md
```

## 在 360 极速浏览器 / 360 极速浏览器 X 中安装

1. 下载或克隆本仓库，得到完整项目目录（**manifest.json 必须位于目录根层**）。
2. 打开 360 极速浏览器 X，在地址栏输入 `360se://extensions` 或 `chrome://extensions` 并回车。
3. 打开右上角的 **开发者模式** 开关。
4. 点击 **加载已解压的扩展程序**，选择本项目根目录。
5. 加载成功后，工具栏会出现蓝色盾牌勾选图标；点击图标打开配置面板。
6. 若提示图标加载失败，确认 `icons/icon16.png`、`icon48.png`、`icon128.png` 存在；可用 `python3 tools/generate_icons.py` 重新生成。

> 本扩展仅使用 `content_scripts`、`chrome.runtime`、`chrome.storage`、`chrome.tabs`、`chrome.action`、`chrome.permissions`（按需主机权限）与 `fetch`，不依赖 `sidePanel`、`tabGroups`、`chrome.tabs.group` 等 360 支持不完整的 API，也不依赖任何外网 CDN。

## 配置示例

### 1. 站点白名单

在「1. 站点白名单」输入 `https://your-domain.com/*`，点击「添加」或「添加当前站点」，再点「保存并授权」。
支持 `*.your-domain.com` 子域名与端口写法；**不允许** `*://*/*` 或 `<all_urls>`。

非白名单站点：内容脚本读取配置后立即退出，不注册监听、不修改 DOM、不发起任何验证码接口请求；后台对每条取码消息也会校验顶层标签页 URL。

### 2. 自定义 HTTP 接口

接口返回 JSON，例如：

```json
{"code": "123456"}
```

或嵌套结构（此时「验证码字段路径」填写 `data.code`）：

```json
{"success": true, "data": {"code": "123456", "expireIn": 60}}
```

- 来源方式选「自定义 HTTP 接口」
- 接口地址填 `https://your-domain.com/api/otp`
- 字段路径填 `code`（留空则自动查找 `code` / `otp` / `sms_code` / `vcode` / `verifyCode` 等常见字段）
- 若接口需要自有服务令牌，可在「自定义请求头」填写 JSON，例如 `{"X-Api-Key": "your-own-token"}`（**不要填写 Cookie**）
- 点击「测试获取（不填入）」接口连通性；点击「立即填入」完成填入

如果你还没有后端取码接口，可直接用仓库自带的 `server/otp-server.mjs`（自有系统签发图片验证码并同步保存答案），详见 `server/README.md`。

POST 示例（请求体模板支持 `{{url}}` `{{origin}}` `{{title}}` `{{pathname}}` 占位符）：

```json
{"site": "{{origin}}", "path": "{{pathname}}"}
```

### 3. 邮箱 / 短信转发 Webhook

在自有服务中把收到的邮箱/短信验证码暂存，并提供一个只读查询接口，例如 `GET https://your-domain.com/api/forwarded-code` 返回 `{"code":"123456"}`。在扩展中选择「邮箱 / 短信转发 Webhook」并填入该地址即可。扩展本身不读取你的邮箱或短信，也不连接任何第三方转发服务。

### 4. 手动输入

来源方式选「手动输入」，填入验证码后点击「立即填入」。验证码仅保存在本机 `chrome.storage.local`，不会上传到任何服务器。

### 5. 输入框与触发

- 默认自动探测常见验证码控件；若页面结构特殊，勾选「手动指定验证码输入框 CSS 选择器」并填写如 `input[name="smsCode"]`。
- 「触发方式」可选「手动点击按钮」或「出现输入框自动触发」。
- 如需要填入后自动提交，勾选「填入后自动提交」，可另行指定提交按钮选择器；默认会在最近表单中查找提交按钮。
- iframe 页面：保持「允许 iframe」勾选；若子框架域名与白名单不同，可在「子框架 URL 规则」中单独填写，例如 `https://sso.your-domain.com/*`。顶层页面仍必须在白名单内。

### 6. 可选增强：本地简单图形验证码 OCR（默认关闭）

1. 勾选「4. 可选增强」中的开关。
2. 选择识别适配层（默认 `local-digit-template`，纯本地 5×7 数字点阵模板匹配，无联网、无付费服务）。
3. 必要时填写验证码图片 CSS 选择器；留空时自动探测常见 `captcha` 图片。
4. 点击「OCR 识别并填入」。置信度不足或跨域图片会给出明确错误提示，不会静默失败。

**替换识别适配层**：在 `ocr-adapter.js` 中通过 `OtpOcrAdapter.register` 注册自有本地实现即可，例如接入你自己部署的本地模型：

```js
globalThis.OtpOcrAdapter.register('my-local-ocr', {
  id: 'my-local-ocr',
  label: '自有本地识别',
  async recognize(imageElement, options) {
    // imageElement 为页面中的 HTMLImageElement；请在本机完成识别
    // 返回 { ok: true, code: '1234', confidence: 0.95 }
    // 失败时返回 { ok: false, error: '识别失败原因' }
  }
});
```

注册后重新加载扩展，popup 的「识别适配层」下拉框会自动出现该选项。

## 权限与隐私说明

- `manifest.json` 中 `permissions` 仅包含 `storage`、`activeTab`、`tabs`；`host_permissions` 为空。
- 使用 `optional_host_permissions` 配合 `chrome.permissions.request`，**仅在点击「保存并授权」时按需申请取码接口域名权限**，不做全站授权；白名单站点不额外申请 host 权限。
- 日志只记录状态、时长、命中的输入框特征与错误原因，**不记录验证码明文、密码或 Cookie**。
- 最近日志、配置与验证码缓存均保存在 `chrome.storage.local`，不上传、不同步。

## 常见问题

**Q：360 浏览器加载时报「清单文件无效」？**
确认下载的是完整目录、`manifest.json` 在根目录，且 360 极速浏览器 X 版本较新（建议 Chromium 内核 96 以上）。不要只加载单个文件。

**Q：提示「尚未授权接口域名」？**
点击 popup 中的「保存并授权」并在浏览器权限弹窗中确认。若浏览器不支持 `optional_host_permissions`，可在 `manifest.json` 的 `host_permissions` 中手动添加你自有接口域名后重新加载扩展。

**Q：React / Vue 表单收不到填入的值？**
本扩展已使用原生 value setter 并派发 `input` / `change` / `keyup` 事件。若仍不生效，请检查是否需要特定框架事件或手动触发提交，并使用「手动 CSS 选择器」精确定位输入框。

**Q：提示「未找到验证码输入框」？**
页面可能使用自定义控件或延迟渲染。可勾选手动 CSS 选择器，或切换为「出现输入框自动触发」；自动模式通过 MutationObserver 监听 DOM 变化。

**Q：iframe 内输入框没有填入？**
确认顶层页面已加入白名单、「允许 iframe」已开启；若子框架域名不同，请填写「子框架 URL 规则」。跨域 iframe 的内容脚本由浏览器在对应框架中独立运行。

**Q：测试取码成功了，但填入时不想重复消费一次性验证码？**
测试取码的结果会写入后台缓存（默认 60 秒），紧接着的「立即填入」会复用该缓存；需要强制刷新时点击「重新取码并填入」。

**Q：接口超时、返回空码或 HTTP 500？**
在弹窗「最近日志」查看具体原因；可调大超时、增加重试次数，或检查字段路径与接口返回格式。所有失败均不会影响页面正常使用。

## 本地开发与校验

```bash
# 仅校验清单、JS 语法、白名单匹配与工具函数（Node 18+）
node tests/validate.mjs

# 可选：重新生成 PNG 图标（Python 3，无第三方依赖）
python3 tools/generate_icons.py
```

## 许可证

MIT
