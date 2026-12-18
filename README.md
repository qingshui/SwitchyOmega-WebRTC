# SwitchyOmega Privacy (Manifest V3)

基于原生 Manifest V3 精简重构的浏览器代理与隐私防泄漏扩展：零构建依赖、零第三方遥测，可直接加载到 Chrome / Edge / Chromium 浏览器中使用。

## 核心能力

### 1. 代理配置（极简两模式 + 一键加规则）
- **自动路由（默认）**：命中代理规则的网站走代理，**未配置的网站默认全部走直连**；若未配置任何规则，自动清空代理接管、走原来网络。
- **全部代理（强制全局）**：强制所有网站全部走选定代理（忽略绕过列表，并可选通过 `<-loopback>` 包含本机 `localhost/127.0.0.1`）；若尚未配置有效代理服务器，自动安全回退到原来网络。
- **当前访问站点一键加规则**：在弹窗中自动识别当前访问域名并生成规则候选，支持一键加入代理规则或一键移出恢复直连。
- **多协议与认证**：支持 `HTTP`、`HTTPS`、`SOCKS4`、`SOCKS5`，支持 HTTP/HTTPS 代理用户名密码自动认证（带防死循环保护）与自定义绕过列表（支持 `<local>`、域名通配符、IPv4 CIDR）。

### 2. 全面隐私防泄漏（零遥测上报）
- **彻底清除原仓库数据上报**：已移除原 fork 中的 `page_statistics.js`、`content_scripts.js` 及对 `analytics.editcookie.com` 的上报代码，本扩展不发送任何外部请求、不上传任何浏览记录。
- **WebRTC 双层防泄漏**：
  - 浏览器网络层：默认开启 `webRTCIPHandlingPolicy = disable_non_proxied_udp`（也支持切换为「仅默认公网接口」或关闭），阻止 STUN/ICE 泄露真实公网与局域网 IP。
  - 页面 JS API 层（可选开关）：通过 MV3 `chrome.scripting` 动态注册 `MAIN` world 脚本（覆盖所有页面及 iframe），在 `document_start` 阶段禁用 `RTCPeerConnection` / `RTCDataChannel` 等 API；关闭时零页面注入。
- **DNS 与追踪防护（默认开启）**：
  - 禁止 DNS / 网络预解析（`networkPredictionEnabled = false`）
  - 禁止超链接 `<a ping>` 审计追踪（`hyperlinkAuditingEnabled = false`）
  - 发送 `Do Not Track (DNT)` 请求头
- **跨站防泄露（独立开关）**：
  - `Referer` 策略：支持「保持默认」、「仅移除跨站/第三方 Referer（基于 MV3 `declarativeNetRequest`）」、「全局禁用 Referer」三档切换。
  - 第三方 Cookie 拦截：独立开关，避免误伤依赖第三方 Cookie 的登录站点。
- **灵活生效范围 & 实时核验**：支持「全局始终生效」或「仅启用代理时生效」，设置页内置实时浏览器策略核验面板。

## 安装使用

1. 打开 Chrome / Edge 地址栏，访问 `chrome://extensions/`
2. 开启右上角 **开发者模式**
3. 点击 **加载已解压的扩展程序**，选择本仓库的 `extension/` 目录即可使用

## 目录结构

```text
extension/                  # 可直接加载的 Manifest V3 扩展目录
├── manifest.json           # MV3 清单
├── background.js           # Service Worker（代理应用、认证、隐私策略与徽标）
├── popup.html              # 弹窗快捷面板
├── options.html            # 完整设置页
├── content/
│   └── webrtc-block.js     # 可选页面级 WebRTC API 禁用脚本（MAIN world）
├── lib/
│   ├── config.js           # 配置模型、校验与本地存储
│   ├── pac-generator.js    # 分域名 PAC 脚本生成与匹配测试
│   ├── proxy-manager.js    # 代理应用、系统回退与 HTTP 代理认证
│   └── privacy-manager.js  # Chrome privacy / scripting / DNR 隐私策略管理
├── ui/                     # 弹窗与设置页样式和交互脚本
└── icons/                  # 扩展图标
tests/                      # Node 原生测试（零外部依赖）
```

## 运行自动化测试

需要 Node.js 18+（零第三方依赖）：

```bash
npm test
```
