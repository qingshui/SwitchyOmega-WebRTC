import {
  STORAGE_KEY,
  createDefaultConfig,
  loadConfig,
  normalizeConfig,
  saveConfig,
} from './lib/config.js';
import {
  applyProxyConfig,
  createProxyAuthController,
  resolveProxyPlan,
} from './lib/proxy-manager.js';
import {
  applyPrivacyConfig,
  inspectPrivacyStatus,
  isPrivacyEffective,
} from './lib/privacy-manager.js';
import { createFailedDomainsTracker } from './lib/failed-domains.js';

let cachedConfig = null;
let lastProxyPlan = null;
let lastPrivacyApply = null;
let lastProxyError = null;
let lastAppliedConfigJson = null;
let applyQueue = Promise.resolve();

const failedDomainsTracker = createFailedDomainsTracker({
  storageArea: chrome.storage?.session || null,
});
const tabBadgeOverridden = new Set();
let lastGlobalBadge = {
  text: '',
  color: '#64748b',
  title: 'SwitchyOmega Privacy',
};

const PROXY_ERROR_HINTS = {
  'net::ERR_PROXY_CERTIFICATE_INVALID':
    'HTTPS 代理证书不受信任（常见于自签名证书）。Chrome 默认拒绝不受信任的 HTTPS 代理证书，请将该证书添加到系统「受信任根证书」，或改用受信任域名证书 / HTTP / SOCKS5 代理。',
  'net::ERR_PROXY_CONNECTION_FAILED':
    '无法连接到代理服务器，请检查服务器 IP、端口、协议及防火墙。',
  'net::ERR_TUNNEL_CONNECTION_FAILED':
    '代理隧道建立失败（HTTPS CONNECT 被拒绝或认证失败），请检查代理账号密码与服务状态。',
  'net::ERR_PROXY_AUTH_UNSUPPORTED':
    '代理认证方式不受 Chrome 支持，请核对代理认证配置。',
  'net::ERR_INVALID_AUTH_CREDENTIALS':
    '代理账号或密码认证失败，请核对用户名和密码。',
  'net::ERR_MANDATORY_PROXY_CONFIGURATION_FAILED':
    '代理配置应用失败，请检查代理或路由规则配置。',
};

function recordProxyError(code, rawDetail = '') {
  const hint = PROXY_ERROR_HINTS[code];
  if (!hint && !code.includes('PROXY')) return;
  lastProxyError = {
    code,
    hint: hint || rawDetail || `代理连接出错：${code}`,
    timestamp: Date.now(),
  };
}

function enqueueApply(fn) {
  const run = applyQueue.then(fn, fn);
  applyQueue = run.then(
    () => {},
    () => {}
  );
  return run;
}

async function getConfigCached() {
  if (cachedConfig) return cachedConfig;
  cachedConfig = await loadConfig();
  return cachedConfig;
}

function buildPrivacyTooltip(privacyConfig, proxyEffectiveMode) {
  const effective = isPrivacyEffective(privacyConfig, proxyEffectiveMode);
  if (!effective) {
    return '隐私保护: 等待代理启用';
  }
  const activeLabels = [];
  if (privacyConfig.webRTCIPHandlingPolicy !== 'default') {
    activeLabels.push('WebRTC');
  }
  if (privacyConfig.blockWebRTCPageApi) {
    activeLabels.push('页面WebRTC禁用');
  }
  if (privacyConfig.disableNetworkPrediction) {
    activeLabels.push('禁DNS预解析');
  }
  if (privacyConfig.disableHyperlinkAuditing) {
    activeLabels.push('禁Ping追踪');
  }
  if (privacyConfig.refererPolicy !== 'default') {
    activeLabels.push('Referer防护');
  }
  if (privacyConfig.blockThirdPartyCookies) {
    activeLabels.push('禁第三方Cookie');
  }
  if (activeLabels.length === 0) {
    return '隐私保护: 未开启防护项';
  }
  return `隐私保护: ${activeLabels.join(' / ')}`;
}

async function updateTabFailureBadge(tabId, failedCount) {
  if (typeof tabId !== 'number' || tabId < 0) return;
  try {
    if (failedCount > 0 && !lastProxyPlan?.disabled) {
      tabBadgeOverridden.add(tabId);
      const badgeText = failedCount > 99 ? '!99' : `!${failedCount}`;
      await chrome.action.setBadgeText({ text: badgeText, tabId });
      await chrome.action.setBadgeBackgroundColor({ color: '#dc2626', tabId });
      await chrome.action.setTitle({
        title: `${lastGlobalBadge.title}\n当前页加载失败域名: ${failedCount} 个`,
        tabId,
      });
    } else if (tabBadgeOverridden.has(tabId)) {
      await chrome.action.setBadgeText({ text: lastGlobalBadge.text, tabId });
      if (lastGlobalBadge.text) {
        await chrome.action.setBadgeBackgroundColor({ color: lastGlobalBadge.color, tabId });
      }
      const nextTitle =
        failedCount > 0
          ? `${lastGlobalBadge.title}\n当前页加载失败域名: ${failedCount} 个`
          : lastGlobalBadge.title;
      await chrome.action.setTitle({ title: nextTitle, tabId });
    }
  } catch {
    // Ignore errors when tab has already closed
    tabBadgeOverridden.delete(tabId);
  }
}

async function updateActionBadge(proxyPlan, config) {
  let badgeText = '';
  let badgeColor = '#64748b';
  let proxyLine = '网络: 原来网络（未配置规则）';

  if (proxyPlan.disabled) {
    badgeText = 'OFF';
    badgeColor = '#64748b';
    proxyLine = '代理总开关: 已关闭（强制直连）';
  } else if (proxyPlan.effectiveMode === 'all' && proxyPlan.activeProfile) {
    const p = proxyPlan.activeProfile;
    badgeText = 'ALL';
    badgeColor = '#7c3aed';
    proxyLine = `全部代理: ${p.name} (${p.scheme}://${p.host}:${p.port})`;
  } else if (proxyPlan.effectiveMode === 'auto') {
    badgeText = 'AUTO';
    badgeColor = '#059669';
    proxyLine = `自动路由: ${proxyPlan.activeRuleCount || 0} 条生效规则`;
  } else if (proxyPlan.fallback) {
    badgeText = 'SYS';
    badgeColor = '#64748b';
    proxyLine = '网络: 未配置有效代理，已自动使用原来网络';
  }

  const privacyLine = buildPrivacyTooltip(config.privacy, proxyPlan.effectiveMode);
  const fullTitle = `SwitchyOmega Privacy\n${proxyLine}\n${privacyLine}`;
  lastGlobalBadge = { text: badgeText, color: badgeColor, title: fullTitle };

  try {
    await chrome.action.setBadgeText({ text: badgeText });
    if (badgeText) {
      await chrome.action.setBadgeBackgroundColor({ color: badgeColor });
    }
    await chrome.action.setTitle({
      title: fullTitle,
    });
  } catch {
    // Ignore badge update errors during transient browser shutdown
  }

  const tabsToRefresh = new Set([
    ...tabBadgeOverridden,
    ...failedDomainsTracker.getTrackedTabIds(),
  ]);
  for (const tabId of tabsToRefresh) {
    const count = failedDomainsTracker.getTabFailureCount(tabId);
    await updateTabFailureBadge(tabId, count);
  }
}

function applyAll(config) {
  const normalized = normalizeConfig(config);
  lastAppliedConfigJson = JSON.stringify(normalized);
  return enqueueApply(async () => {
    cachedConfig = normalized;
    lastProxyError = null;

    const proxyPlan = await applyProxyConfig(normalized.proxy);
    lastProxyPlan = proxyPlan;

    const privacyApply = await applyPrivacyConfig(normalized.privacy, {
      proxyEffectiveMode: proxyPlan.effectiveMode,
    });
    lastPrivacyApply = privacyApply;

    await updateActionBadge(proxyPlan, normalized);

    return {
      config: normalized,
      proxyPlan,
      privacyApply,
    };
  });
}

async function syncFromStorage() {
  const config = await loadConfig();
  return applyAll(config);
}

async function getProxyControlState() {
  try {
    const info = await chrome.proxy.settings.get({});
    return {
      levelOfControl: info?.levelOfControl || 'unknown',
      value: info?.value || null,
    };
  } catch (err) {
    return {
      levelOfControl: 'unknown',
      error: err?.message || String(err),
    };
  }
}

// Register proxy authentication and request failure listeners synchronously at top level
const authController = createProxyAuthController(getConfigCached);
if (chrome.webRequest?.onAuthRequired) {
  chrome.webRequest.onAuthRequired.addListener(
    authController.handleAuthRequired,
    { urls: ['<all_urls>'] },
    ['asyncBlocking']
  );
}
if (chrome.webRequest?.onBeforeRequest) {
  chrome.webRequest.onBeforeRequest.addListener(
    (details) => {
      if (details?.type === 'main_frame' && typeof details.tabId === 'number' && details.tabId >= 0) {
        failedDomainsTracker.clearTab(details.tabId);
        updateTabFailureBadge(details.tabId, 0);
      }
    },
    { urls: ['<all_urls>'], types: ['main_frame'] }
  );
}
if (chrome.webRequest?.onCompleted) {
  chrome.webRequest.onCompleted.addListener(
    (details) => {
      authController.clearRequest(details.requestId);
      if (lastProxyError && /^https?:\/\//i.test(details.url || '')) {
        lastProxyError = null;
      }
    },
    { urls: ['<all_urls>'] }
  );
}
if (chrome.webRequest?.onErrorOccurred) {
  chrome.webRequest.onErrorOccurred.addListener(
    (details) => {
      authController.clearRequest(details.requestId);
      if (details?.error) {
        recordProxyError(details.error);
      }
      const tracked = failedDomainsTracker.recordError(details);
      if (tracked.recorded) {
        updateTabFailureBadge(tracked.tabId, tracked.domainCount);
      }
    },
    { urls: ['<all_urls>'] }
  );
}

if (chrome.tabs?.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    tabBadgeOverridden.delete(tabId);
    failedDomainsTracker.clearTab(tabId);
  });
}

if (chrome.proxy?.onProxyError) {
  chrome.proxy.onProxyError.addListener((details) => {
    if (details?.error) {
      recordProxyError(details.error, details.details || '');
    }
  });
}

chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.local.get([STORAGE_KEY]);
  if (!existing?.[STORAGE_KEY]) {
    const defaults = createDefaultConfig();
    await saveConfig(defaults);
    await applyAll(defaults);
  } else {
    await syncFromStorage();
  }
});

chrome.runtime.onStartup.addListener(async () => {
  await syncFromStorage();
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local' || !changes[STORAGE_KEY]) return;
  const next = normalizeConfig(changes[STORAGE_KEY].newValue);
  if (JSON.stringify(next) === lastAppliedConfigJson) return;
  applyAll(next).catch((err) => {
    console.error('[SwitchyOmega Privacy] Failed to apply updated config:', err);
  });
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') {
    return false;
  }

  (async () => {
    try {
      if (message.type === 'GET_STATUS') {
        const config = await getConfigCached();
        const proxyPlan = resolveProxyPlan(config.proxy);
        const tabId = typeof message.tabId === 'number' ? message.tabId : -1;
        const [privacyStatus, proxyControl, failedDomains] = await Promise.all([
          inspectPrivacyStatus(),
          getProxyControlState(),
          tabId >= 0 ? failedDomainsTracker.getTabFailures(tabId) : Promise.resolve([]),
        ]);
        sendResponse({
          ok: true,
          config,
          proxyPlan,
          privacyStatus,
          proxyControl,
          lastProxyError,
          failedDomains,
        });
        return;
      }

      if (message.type === 'GET_FAILED_DOMAINS') {
        const tabId = typeof message.tabId === 'number' ? message.tabId : -1;
        const failedDomains = tabId >= 0 ? await failedDomainsTracker.getTabFailures(tabId) : [];
        sendResponse({
          ok: true,
          failedDomains,
        });
        return;
      }

      if (message.type === 'CLEAR_FAILED_DOMAINS') {
        const tabId = typeof message.tabId === 'number' ? message.tabId : -1;
        if (tabId >= 0) {
          failedDomainsTracker.clearTab(tabId);
          await updateTabFailureBadge(tabId, 0);
        }
        sendResponse({
          ok: true,
          failedDomains: [],
        });
        return;
      }

      if (message.type === 'SAVE_CONFIG') {
        const saved = await saveConfig(message.config);
        const applied = await applyAll(saved);
        const [privacyStatus, proxyControl] = await Promise.all([
          inspectPrivacyStatus(),
          getProxyControlState(),
        ]);
        sendResponse({
          ok: true,
          config: applied.config,
          proxyPlan: applied.proxyPlan,
          privacyApply: applied.privacyApply,
          privacyStatus,
          proxyControl,
          lastProxyError,
        });
        return;
      }

      if (message.type === 'RESET_CONFIG') {
        const defaults = createDefaultConfig();
        const saved = await saveConfig(defaults);
        const applied = await applyAll(saved);
        const [privacyStatus, proxyControl] = await Promise.all([
          inspectPrivacyStatus(),
          getProxyControlState(),
        ]);
        sendResponse({
          ok: true,
          config: applied.config,
          proxyPlan: applied.proxyPlan,
          privacyStatus,
          proxyControl,
        });
        return;
      }

      if (message.type === 'INSPECT_PRIVACY') {
        const [privacyStatus, proxyControl] = await Promise.all([
          inspectPrivacyStatus(),
          getProxyControlState(),
        ]);
        sendResponse({
          ok: true,
          privacyStatus,
          proxyControl,
        });
        return;
      }

      if (message.type === 'APPLY_ALL') {
        const applied = await syncFromStorage();
        const [privacyStatus, proxyControl] = await Promise.all([
          inspectPrivacyStatus(),
          getProxyControlState(),
        ]);
        sendResponse({
          ok: true,
          config: applied.config,
          proxyPlan: applied.proxyPlan,
          privacyStatus,
          proxyControl,
        });
        return;
      }

      sendResponse({ ok: false, error: `Unknown message type: ${message.type}` });
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();

  return true;
});

// Initialize on service worker wake-up
failedDomainsTracker.hydrate().catch(() => {});
syncFromStorage().catch((err) => {
  console.error('[SwitchyOmega Privacy] Initial sync error:', err);
});
