import { normalizeHost } from './config.js';
import { compileRuleMatcher } from './pac-generator.js';

export const FAILED_DOMAINS_SESSION_KEY = 'omega_privacy_failed_domains_v1';

// Benign / non-network failures that shouldn't pollute the manual proxy reference list
export const IGNORED_REQUEST_ERRORS = new Set([
  'net::ERR_ABORTED',
  'net::ERR_BLOCKED_BY_CLIENT',
  'net::ERR_BLOCKED_BY_RESPONSE',
  'net::ERR_BLOCKED_BY_ORB',
  'net::ERR_BLOCKED_BY_CSP',
  'net::ERR_BLOCKED_BY_ADMINISTRATOR',
  'net::ERR_CACHE_MISS',
  'net::ERR_CACHE_READ_FAILURE',
  'net::ERR_UNKNOWN_URL_SCHEME',
  'net::ERR_FILE_NOT_FOUND',
]);

const ERROR_LABELS = {
  'net::ERR_CONNECTION_TIMED_OUT': '连接超时',
  'net::ERR_TIMED_OUT': '请求超时',
  'net::ERR_CONNECTION_RESET': '连接被重置',
  'net::ERR_CONNECTION_CLOSED': '连接被关闭',
  'net::ERR_CONNECTION_REFUSED': '连接被拒绝',
  'net::ERR_CONNECTION_ABORTED': '连接中断',
  'net::ERR_NAME_NOT_RESOLVED': '域名解析失败',
  'net::ERR_NAME_RESOLUTION_FAILED': '域名解析失败',
  'net::ERR_ADDRESS_UNREACHABLE': '地址不可达',
  'net::ERR_NETWORK_ACCESS_DENIED': '网络访问受阻',
  'net::ERR_SOCKET_NOT_CONNECTED': '连接未建立',
  'net::ERR_EMPTY_RESPONSE': '服务器无响应',
  'net::ERR_SSL_PROTOCOL_ERROR': 'SSL 协议错误',
  'net::ERR_SSL_VERSION_OR_CIPHER_MISMATCH': 'SSL 握手失败',
  'net::ERR_SSL_HANDSHAKE_NOT_COMPLETED': 'SSL 握手未完成',
  'net::ERR_QUIC_PROTOCOL_ERROR': 'QUIC 连接失败',
  'net::ERR_HTTP2_PROTOCOL_ERROR': 'HTTP/2 连接失败',
  'net::ERR_PROXY_CONNECTION_FAILED': '代理连接失败',
  'net::ERR_TUNNEL_CONNECTION_FAILED': '代理隧道失败',
  'net::ERR_PROXY_CERTIFICATE_INVALID': '代理证书无效',
  'net::ERR_INTERNET_DISCONNECTED': '网络已断开',
  'net::ERR_FAILED': '请求加载失败',
};

const RESOURCE_TYPE_LABELS = {
  main_frame: '页面',
  sub_frame: '内嵌页',
  script: '脚本',
  stylesheet: '样式',
  xmlhttprequest: '接口',
  image: '图片',
  font: '字体',
  media: '媒体',
  websocket: 'WS',
  ping: '信标',
  object: '对象',
  other: '数据',
};

export function formatErrorLabel(errorCode) {
  const code = String(errorCode || '').trim();
  if (!code) return '加载失败';
  if (ERROR_LABELS[code]) return ERROR_LABELS[code];
  if (code.startsWith('net::ERR_CERT_')) return '证书校验失败';
  if (code.startsWith('net::ERR_SSL_')) return 'SSL 连接失败';
  if (code.includes('PROXY')) return '代理连接失败';
  if (code.includes('TIMED_OUT')) return '连接超时';
  return code.replace(/^net::/, '');
}

export function formatResourceTypeLabel(resourceType) {
  return RESOURCE_TYPE_LABELS[resourceType] || '数据';
}

export function extractHostFromUrl(rawUrl) {
  const str = String(rawUrl || '').trim();
  if (!/^(?:https?|wss?):\/\//i.test(str)) {
    return '';
  }
  try {
    const parsed = new URL(str);
    return normalizeHost(parsed.hostname).toLowerCase();
  } catch {
    return '';
  }
}

export function shouldTrackFailedRequest(details) {
  if (!details || typeof details !== 'object') return false;
  if (typeof details.tabId !== 'number' || details.tabId < 0) return false;
  const error = String(details.error || '').trim();
  if (!error || IGNORED_REQUEST_ERRORS.has(error)) return false;
  const host = extractHostFromUrl(details.url);
  if (!host) return false;
  return true;
}

export function findMatchingEnabledRule(rules, host, sampleUrl = '') {
  const cleanHost = normalizeHost(String(host || '')).toLowerCase();
  if (!cleanHost) return null;
  const url = sampleUrl || `https://${cleanHost}/`;
  for (const rule of rules || []) {
    if (rule.enabled === false) continue;
    const matcher = compileRuleMatcher(rule.pattern);
    if (matcher && matcher.test(url, cleanHost)) {
      return rule;
    }
  }
  return null;
}

function sortFailedDomainItems(items) {
  return [...items].sort((a, b) => {
    const aMain = a.resourceTypes.includes('main_frame') ? 1 : 0;
    const bMain = b.resourceTypes.includes('main_frame') ? 1 : 0;
    if (aMain !== bMain) return bMain - aMain;
    if (a.count !== b.count) return b.count - a.count;
    return b.lastSeenAt - a.lastSeenAt;
  });
}

/**
 * Tracks per-tab failed domains with optional chrome.storage.session persistence
 * so data survives Manifest V3 service worker restarts.
 */
export function createFailedDomainsTracker({
  storageArea = null,
  maxTabs = 50,
  maxDomainsPerTab = 50,
} = {}) {
  // Map<tabId, Map<host, entry>>
  const tabsMap = new Map();
  let hydrated = false;
  let hydratePromise = null;
  let persistTimer = null;

  function serializeState() {
    const out = {};
    for (const [tabId, hostMap] of tabsMap.entries()) {
      if (hostMap.size === 0) continue;
      out[String(tabId)] = Array.from(hostMap.values());
    }
    return out;
  }

  async function flushPersist() {
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    if (!storageArea || typeof storageArea.set !== 'function') return;
    try {
      await storageArea.set({ [FAILED_DOMAINS_SESSION_KEY]: serializeState() });
    } catch {
      // Ignore transient session storage errors
    }
  }

  function schedulePersist() {
    if (!storageArea || typeof storageArea.set !== 'function') return;
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      flushPersist();
    }, 150);
  }

  async function hydrate() {
    if (hydrated) return;
    if (hydratePromise) return hydratePromise;

    hydratePromise = (async () => {
      if (!storageArea || typeof storageArea.get !== 'function') {
        hydrated = true;
        return;
      }
      try {
        const stored = await storageArea.get([FAILED_DOMAINS_SESSION_KEY]);
        const raw = stored?.[FAILED_DOMAINS_SESSION_KEY];
        if (raw && typeof raw === 'object') {
          for (const [tabIdStr, list] of Object.entries(raw)) {
            const tabId = Number(tabIdStr);
            if (!Number.isInteger(tabId) || tabId < 0 || !Array.isArray(list)) continue;
            // Preserve any newer entries recorded before hydrate completed
            let hostMap = tabsMap.get(tabId);
            if (!hostMap) {
              hostMap = new Map();
              tabsMap.set(tabId, hostMap);
            }
            for (const item of list) {
              if (!item || typeof item.host !== 'string' || hostMap.has(item.host)) continue;
              hostMap.set(item.host, {
                host: item.host,
                count: Number(item.count) || 1,
                lastError: String(item.lastError || ''),
                errorLabel: String(item.errorLabel || formatErrorLabel(item.lastError)),
                resourceTypes: Array.isArray(item.resourceTypes) ? item.resourceTypes : ['other'],
                sampleUrl: String(item.sampleUrl || ''),
                firstSeenAt: Number(item.firstSeenAt) || Date.now(),
                lastSeenAt: Number(item.lastSeenAt) || Date.now(),
              });
            }
          }
        }
      } catch {
        // Ignore storage read errors
      } finally {
        hydrated = true;
      }
    })();

    return hydratePromise;
  }

  function pruneOldTabs() {
    while (tabsMap.size > maxTabs) {
      const oldestKey = tabsMap.keys().next().value;
      tabsMap.delete(oldestKey);
    }
  }

  function recordError(details) {
    if (!shouldTrackFailedRequest(details)) {
      return { recorded: false, tabId: details?.tabId ?? -1, domainCount: 0 };
    }

    const tabId = details.tabId;
    const host = extractHostFromUrl(details.url);
    const error = String(details.error || '').trim();
    const resourceType = String(details.type || 'other');
    const now = typeof details.timeStamp === 'number' && details.timeStamp > 0
      ? Math.round(details.timeStamp)
      : Date.now();

    let hostMap = tabsMap.get(tabId);
    if (!hostMap) {
      hostMap = new Map();
      tabsMap.set(tabId, hostMap);
      pruneOldTabs();
    } else {
      // Refresh LRU insertion order
      tabsMap.delete(tabId);
      tabsMap.set(tabId, hostMap);
    }

    const existing = hostMap.get(host);
    if (existing) {
      existing.count += 1;
      existing.lastError = error;
      existing.errorLabel = formatErrorLabel(error);
      existing.sampleUrl = details.url || existing.sampleUrl;
      existing.lastSeenAt = now;
      if (!existing.resourceTypes.includes(resourceType)) {
        existing.resourceTypes.push(resourceType);
      }
    } else {
      if (hostMap.size >= maxDomainsPerTab) {
        const oldestHost = hostMap.keys().next().value;
        hostMap.delete(oldestHost);
      }
      hostMap.set(host, {
        host,
        count: 1,
        lastError: error,
        errorLabel: formatErrorLabel(error),
        resourceTypes: [resourceType],
        sampleUrl: details.url || '',
        firstSeenAt: now,
        lastSeenAt: now,
      });
    }

    schedulePersist();
    return { recorded: true, tabId, domainCount: hostMap.size };
  }

  function clearTab(tabId) {
    if (typeof tabId !== 'number' || tabId < 0) return false;
    const existed = tabsMap.delete(tabId);
    if (existed) {
      schedulePersist();
    }
    return existed;
  }

  async function getTabFailures(tabId) {
    await hydrate();
    if (typeof tabId !== 'number' || tabId < 0) return [];
    const hostMap = tabsMap.get(tabId);
    if (!hostMap || hostMap.size === 0) return [];
    return sortFailedDomainItems(
      Array.from(hostMap.values()).map((item) => ({
        ...item,
        resourceTypes: [...item.resourceTypes],
      }))
    );
  }

  function getTabFailureCount(tabId) {
    if (typeof tabId !== 'number' || tabId < 0) return 0;
    return tabsMap.get(tabId)?.size || 0;
  }

  function getTrackedTabIds() {
    return Array.from(tabsMap.keys());
  }

  return {
    hydrate,
    flushPersist,
    recordError,
    clearTab,
    getTabFailures,
    getTabFailureCount,
    getTrackedTabIds,
  };
}
