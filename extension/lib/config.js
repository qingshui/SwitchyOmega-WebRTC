export const STORAGE_KEY = 'omega_privacy_config_v1';

export const VALID_PROXY_MODES = ['auto', 'all'];
export const VALID_SCHEMES = ['http', 'https', 'socks4', 'socks5'];
export const VALID_WEBRTC_POLICIES = [
  'disable_non_proxied_udp',
  'default_public_interface_only',
  'default',
];
export const VALID_REFERER_POLICIES = ['default', 'third_party', 'disable'];
export const VALID_PRIVACY_SCOPES = ['always', 'proxy_only'];

export const DEFAULT_BYPASS_LIST = [
  'localhost',
  '127.0.0.1',
  '::1',
  '<local>',
];

export function createDefaultConfig() {
  return {
    version: 1,
    proxy: {
      enabled: true,
      mode: 'auto',
      activeProfileId: null,
      forceIncludeLoopback: false,
      profiles: [],
      rules: [],
    },
    privacy: {
      scope: 'always',
      webRTCIPHandlingPolicy: 'disable_non_proxied_udp',
      blockWebRTCPageApi: false,
      disableNetworkPrediction: true,
      disableHyperlinkAuditing: true,
      enableDoNotTrack: true,
      refererPolicy: 'default',
      blockThirdPartyCookies: false,
    },
  };
}

export function generateId(prefix = 'id') {
  const random = Math.random().toString(36).slice(2, 10);
  const time = Date.now().toString(36);
  return `${prefix}_${time}_${random}`;
}

export function normalizeHost(host) {
  if (typeof host !== 'string') return '';
  let trimmed = host.trim();
  // Strip wrapping IPv6 brackets if present, as Chrome proxy API expects raw host
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function isValidHost(host) {
  const normalized = normalizeHost(host);
  if (!normalized) return false;
  // Reject whitespace, schemes, paths, or control characters
  if (/[\s/\\?#@]/.test(normalized)) return false;
  // Basic check for hostname, IPv4, or IPv6 characters
  return /^[a-zA-Z0-9.:_-]+$/.test(normalized);
}

export function parsePort(port) {
  if (typeof port === 'number') {
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
  }
  if (typeof port === 'string' && /^\d+$/.test(port.trim())) {
    const n = Number(port.trim());
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
  }
  return null;
}

export function isIpAddress(host) {
  const clean = normalizeHost(host);
  if (!clean) return false;
  if (clean.includes(':')) return true;
  const parts = clean.split('.');
  if (parts.length !== 4) return false;
  return parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) >= 0 && Number(p) <= 255);
}

const DEFAULT_SCHEME_PORTS = {
  http: 80,
  https: 443,
  socks4: 1080,
  socks5: 1080,
};

function safeDecodeComponent(str) {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

/**
 * Parse a proxy URI or shorthand string into structured proxy fields.
 * Supported formats:
 * - https://user:pass@203.0.113.10:8443
 * - http://user:pass@proxy.example.com:8080
 * - socks5://127.0.0.1:1080  (also accepts socks://, socks5h://, socks4a://)
 * - user:pass@host:port
 * - host:port
 * - [::1]:8080 / https://user:pass@[::1]:8443
 * - host:port:user:pass
 */
export function parseProxyInput(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw) {
    return { ok: false, error: '请输入代理地址' };
  }

  let scheme = 'http';
  let rest = raw;

  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(rest);
  if (schemeMatch) {
    const rawScheme = schemeMatch[1].toLowerCase();
    if (rawScheme === 'socks' || rawScheme === 'socks5h') {
      scheme = 'socks5';
    } else if (rawScheme === 'socks4a') {
      scheme = 'socks4';
    } else if (VALID_SCHEMES.includes(rawScheme)) {
      scheme = rawScheme;
    } else {
      return { ok: false, error: `不支持的代理协议：${rawScheme}` };
    }
    rest = rest.slice(schemeMatch[0].length);
  }

  // Strip trailing path/query/hash (e.g. trailing "/")
  const slashIdx = rest.search(/[/?#]/);
  if (slashIdx >= 0) {
    rest = rest.slice(0, slashIdx);
  }

  let username = '';
  let password = '';
  let hostPort = rest;

  const lastAt = rest.lastIndexOf('@');
  if (lastAt >= 0) {
    const authPart = rest.slice(0, lastAt);
    hostPort = rest.slice(lastAt + 1);
    const colonIdx = authPart.indexOf(':');
    if (colonIdx >= 0) {
      username = safeDecodeComponent(authPart.slice(0, colonIdx));
      password = safeDecodeComponent(authPart.slice(colonIdx + 1));
    } else {
      username = safeDecodeComponent(authPart);
    }
  } else if (!schemeMatch && !rest.startsWith('[')) {
    // Support host:port:user:pass shorthand
    const parts = rest.split(':');
    if (parts.length >= 4 && parsePort(parts[1]) !== null) {
      hostPort = `${parts[0]}:${parts[1]}`;
      username = safeDecodeComponent(parts[2]);
      password = safeDecodeComponent(parts.slice(3).join(':'));
    }
  }

  let host = '';
  let port = null;

  if (hostPort.startsWith('[')) {
    const closeIdx = hostPort.indexOf(']');
    if (closeIdx < 0) {
      return { ok: false, error: 'IPv6 地址缺少闭合括号 ]' };
    }
    host = hostPort.slice(1, closeIdx);
    const after = hostPort.slice(closeIdx + 1);
    if (after.startsWith(':')) {
      port = parsePort(after.slice(1));
      if (port === null) {
        return { ok: false, error: '端口无效（需为 1-65535 的整数）' };
      }
    } else if (after === '') {
      port = DEFAULT_SCHEME_PORTS[scheme];
    } else {
      return { ok: false, error: 'IPv6 地址格式无效' };
    }
  } else {
    const colonIdx = hostPort.lastIndexOf(':');
    if (colonIdx >= 0 && hostPort.indexOf(':') === colonIdx) {
      host = hostPort.slice(0, colonIdx);
      port = parsePort(hostPort.slice(colonIdx + 1));
      if (port === null) {
        return { ok: false, error: '端口无效（需为 1-65535 的整数）' };
      }
    } else {
      host = hostPort;
      port = schemeMatch ? DEFAULT_SCHEME_PORTS[scheme] : null;
    }
  }

  host = normalizeHost(host);
  if (!isValidHost(host)) {
    return { ok: false, error: '无法识别有效的服务器地址' };
  }
  if (port === null) {
    return { ok: false, error: '请包含端口号，例如 127.0.0.1:7890' };
  }

  const displayHost = host.includes(':') ? `[${host}]` : host;
  return {
    ok: true,
    scheme,
    host,
    port,
    username,
    password,
    suggestedName: `${scheme.toUpperCase()} ${displayHost}:${port}`,
  };
}

export function isValidProxyProfile(profile) {
  if (!profile || typeof profile !== 'object') return false;
  if (!VALID_SCHEMES.includes(profile.scheme)) return false;
  if (!isValidHost(profile.host)) return false;
  if (parsePort(profile.port) === null) return false;
  return true;
}

export function normalizeBypassList(input) {
  const rawList = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/\r?\n|,/)
      : [];
  const seen = new Set();
  const result = [];
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function normalizeProfile(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : generateId('prof');
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : '未命名代理';
  const scheme = VALID_SCHEMES.includes(raw.scheme) ? raw.scheme : 'http';
  const host = normalizeHost(raw.host);
  const port = parsePort(raw.port);
  const username = typeof raw.username === 'string' ? raw.username : '';
  const password = typeof raw.password === 'string' ? raw.password : '';
  const bypassList = raw.bypassList !== undefined
    ? normalizeBypassList(raw.bypassList)
    : [...DEFAULT_BYPASS_LIST];

  return {
    id,
    name,
    scheme,
    host,
    port: port ?? 0,
    username,
    password,
    bypassList,
  };
}

export function normalizeRule(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.action === 'direct') return null;
  const pattern = typeof raw.pattern === 'string' ? raw.pattern.trim() : '';
  if (!pattern) return null;
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : generateId('rule');
  const profileId = typeof raw.profileId === 'string' ? raw.profileId.trim() : '';
  const enabled = raw.enabled !== false;
  return {
    id,
    pattern,
    profileId,
    enabled,
  };
}

export function normalizeConfig(raw) {
  const defaults = createDefaultConfig();
  if (!raw || typeof raw !== 'object') {
    return defaults;
  }

  const rawProxy = raw.proxy && typeof raw.proxy === 'object' ? raw.proxy : {};
  const profiles = Array.isArray(rawProxy.profiles)
    ? rawProxy.profiles.map(normalizeProfile).filter(Boolean)
    : [];
  const profileIds = new Set(profiles.map((p) => p.id));

  let activeProfileId =
    typeof rawProxy.activeProfileId === 'string' && profileIds.has(rawProxy.activeProfileId)
      ? rawProxy.activeProfileId
      : null;

  if (!activeProfileId && profiles.length > 0) {
    const firstValid = profiles.find(isValidProxyProfile);
    activeProfileId = firstValid ? firstValid.id : profiles[0].id;
  }

  const rules = Array.isArray(rawProxy.rules)
    ? rawProxy.rules.map(normalizeRule).filter(Boolean).map((rule) => ({
        ...rule,
        profileId: rule.profileId && profileIds.has(rule.profileId) ? rule.profileId : '',
      }))
    : [];

  let mode = defaults.proxy.mode;
  if (rawProxy.mode === 'all' || rawProxy.mode === 'force' || rawProxy.mode === 'fixed') {
    mode = 'all';
  } else if (rawProxy.mode === 'auto' || rawProxy.mode === 'system') {
    mode = 'auto';
  }
  const enabled = typeof rawProxy.enabled === 'boolean' ? rawProxy.enabled : defaults.proxy.enabled;
  const forceIncludeLoopback = Boolean(rawProxy.forceIncludeLoopback);

  const rawPrivacy = raw.privacy && typeof raw.privacy === 'object' ? raw.privacy : {};
  const privacy = {
    scope: VALID_PRIVACY_SCOPES.includes(rawPrivacy.scope)
      ? rawPrivacy.scope
      : defaults.privacy.scope,
    webRTCIPHandlingPolicy: VALID_WEBRTC_POLICIES.includes(rawPrivacy.webRTCIPHandlingPolicy)
      ? rawPrivacy.webRTCIPHandlingPolicy
      : defaults.privacy.webRTCIPHandlingPolicy,
    blockWebRTCPageApi:
      typeof rawPrivacy.blockWebRTCPageApi === 'boolean'
        ? rawPrivacy.blockWebRTCPageApi
        : defaults.privacy.blockWebRTCPageApi,
    disableNetworkPrediction:
      typeof rawPrivacy.disableNetworkPrediction === 'boolean'
        ? rawPrivacy.disableNetworkPrediction
        : defaults.privacy.disableNetworkPrediction,
    disableHyperlinkAuditing:
      typeof rawPrivacy.disableHyperlinkAuditing === 'boolean'
        ? rawPrivacy.disableHyperlinkAuditing
        : defaults.privacy.disableHyperlinkAuditing,
    enableDoNotTrack:
      typeof rawPrivacy.enableDoNotTrack === 'boolean'
        ? rawPrivacy.enableDoNotTrack
        : defaults.privacy.enableDoNotTrack,
    refererPolicy: VALID_REFERER_POLICIES.includes(rawPrivacy.refererPolicy)
      ? rawPrivacy.refererPolicy
      : defaults.privacy.refererPolicy,
    blockThirdPartyCookies:
      typeof rawPrivacy.blockThirdPartyCookies === 'boolean'
        ? rawPrivacy.blockThirdPartyCookies
        : defaults.privacy.blockThirdPartyCookies,
  };

  return {
    version: 1,
    proxy: {
      enabled,
      mode,
      activeProfileId,
      forceIncludeLoopback,
      profiles,
      rules,
    },
    privacy,
  };
}

export async function loadConfig(storageArea = chrome.storage.local) {
  const result = await storageArea.get([STORAGE_KEY]);
  return normalizeConfig(result?.[STORAGE_KEY]);
}

export async function saveConfig(config, storageArea = chrome.storage.local) {
  const normalized = normalizeConfig(config);
  await storageArea.set({ [STORAGE_KEY]: normalized });
  return normalized;
}
