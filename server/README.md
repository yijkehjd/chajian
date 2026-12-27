# 自有系统验证码签发与查询服务

零第三方依赖的 Node.js 18+ 示例，用于**你自有或已明确授权的系统**：服务端自己生成图片验证码并保存答案，再通过带鉴权的接口把答案返回给本扩展。

**合规边界**：不抓取、不识别任何第三方站点的验证码，不接打码平台，不采集密码与 Cookie。若要接入第三方登录页，请由该站点方提供授权答案接口。

## 启动

```bash
OTP_API_KEY="你自己的随机密钥" OTP_PORT=8787 node server/otp-server.mjs
```

- 未设置 `OTP_API_KEY` 且监听 `127.0.0.1` 时，会随机生成临时密钥并打印在控制台；非本机监听必须显式设置密钥。
- 默认只监听 `127.0.0.1`。生产环境请放在自有 HTTPS 反向代理后，并启用 HTTPS，不要明文暴露到公网。
- 答案仅保存在服务进程内存中，默认 60 秒过期（`OTP_TTL_MS` 可调整），服务重启即失效；多实例部署需换成共享 Redis 并按 ticket 路由。

## 接口

| 接口 | 说明 |
|---|---|
| `GET /api/captcha` | 签发验证码，返回 `{"ticket":"...","imageUrl":"/captcha/<ticket>.svg","expiresAt":...}` |
| `GET /captcha/<ticket>.svg` | 返回验证码图片（SVG 中只有几何笔画，不含明文答案） |
| `GET /api/otp` | 需请求头 `X-Api-Key`，返回 `{"code":"123456"}`；可带 `?ticket=...` 精确查询，不带时返回当前最新未过期的码 |
| `POST /api/verify` | 登录提交 `{"ticket":"...","code":"..."}`，核对成功后立即销毁该 ticket |

所有响应均不带 `Set-Cookie`；`/api/otp` 带 `Cache-Control: no-store`。

## 扩展配置（popup）

1. **白名单**：`https://你的域名/*`
2. **来源方式**：`自定义 HTTP 接口`
3. **接口地址**：`https://你的域名/api/otp`
4. **请求方法**：`GET`
5. **验证码字段路径**：`code`
6. **自定义请求头**：`{"X-Api-Key":"你自己的随机密钥"}`
7. 点 **「测试获取（不填入）」** 确认能返回 `{"code":"..."}`，再点 **「保存并授权」**，最后点 **「立即填入」**。

> 扩展请求固定使用 `credentials:'omit'` 且禁止 Cookie 请求头，因此鉴权只能走 `X-Api-Key` 这类自有头。
> 当前扩展的接口地址是静态配置，不支持从页面 URL 动态拼接 `ticket`；所以 `/api/otp` 不带 ticket 时返回最近签发的一个有效码，适合自有单账号 / 内部测试环境。多用户并发场景需要先给扩展增加 `{{query.ticket}}` 模板变量，再用 `/api/otp?ticket={{query.ticket}}` 精确绑定。

## 登录页对接

```js
// 页面加载时获取验证码
const { ticket, imageUrl } = await (await fetch('/api/captcha')).json();
captchaImg.src = imageUrl;

// 提交登录时，把 ticket 与用户输入的验证码一起交给业务服务端校验
await fetch('/api/verify', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ ticket, code: document.querySelector('input[name="captcha"]').value })
});
```

实际业务中应把 `/api/verify` 的校验逻辑合并进你的登录接口，并绑定用户会话，避免验证码被跨账号复用。

## 测试

```bash
node server/test-otp-server.mjs
# server/test-otp-server.mjs: 9/9 通过
```
