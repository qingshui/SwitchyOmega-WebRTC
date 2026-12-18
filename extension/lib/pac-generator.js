import { isValidProxyProfile, normalizeHost, parsePort } from './config.js';

export function formatPacDirective(profile) {
  if (!isValidProxyProfile(profile)) {
    return 'DIRECT';
  }
  const rawHost = normalizeHost(profile.host);
  const host = rawHost.includes(':') ? `[${rawHost}]` : rawHost;
  const port = parsePort(profile.port);
  switch (profile.scheme) {
    case 'http':
      return `PROXY ${host}:${port}`;
    case 'https':
      return `HTTPS ${host}:${port}`;
    case 'socks4':
      return `SOCKS ${host}:${port}`;
    case 'socks5':
      return `SOCKS5 ${host}:${port}`;
    default:
      return 'DIRECT';
  }
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function compileRuleMatcher(pattern) {
  const trimmed = String(pattern || '').trim();
  if (!trimmed) return null;

  // Regex pattern: /.../ or /.../i
  if (trimmed.startsWith('/') && trimmed.length > 2) {
    const lastSlash = trimmed.lastIndexOf('/');
    if (lastSlash > 0) {
      const body = trimmed.slice(1, lastSlash);
      const flags = trimmed.slice(lastSlash + 1);
      if (/^[gimsuy]*$/.test(flags)) {
        try {
          // Validate regex compilation
          const re = new RegExp(body, flags.replace(/g/g, ''));
          return {
            type: 'regex',
            target: 'url',
            source: re.source,
            flags: re.flags,
            test: (url) => re.test(url),
          };
        } catch {
          return null;
        }
      }
    }
  }

  // Full URL wildcard if contains :// or /
  if (trimmed.includes('://') || trimmed.includes('/')) {
    const regexStr = '^' + trimmed.split('*').map(escapeRegExp).join('.*') + '$';
    const re = new RegExp(regexStr, 'i');
    return {
      type: 'url_wildcard',
      target: 'url',
      source: re.source,
      flags: re.flags,
      test: (url) => re.test(url),
    };
  }

  // Leading *.domain.com matches both domain.com and any subdomain *.domain.com
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('*.')) {
    const base = lower.slice(2);
    if (!base) return null;
    const escapedBase = base.split('*').map(escapeRegExp).join('.*');
    const regexStr = `^(?:.+\\.)?${escapedBase}$`;
    const re = new RegExp(regexStr, 'i');
    return {
      type: 'host_wildcard',
      target: 'host',
      source: re.source,
      flags: re.flags,
      test: (_url, host) => re.test(host),
    };
  }

  // Host wildcard (with * anywhere) or exact host
  const regexStr = '^' + lower.split('*').map(escapeRegExp).join('.*') + '$';
  const re = new RegExp(regexStr, 'i');
  return {
    type: 'host_wildcard',
    target: 'host',
    source: re.source,
    flags: re.flags,
    test: (_url, host) => re.test(host),
  };
}

function parseIpv4ToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const val = Number(part);
    if (val < 0 || val > 255) return null;
    num = (num << 8) | val;
  }
  return num >>> 0;
}

export function matchesBypassEntry(entry, host, port = '') {
  const raw = String(entry || '').trim().toLowerCase();
  if (!raw) return false;
  const cleanHost = normalizeHost(String(host || '')).toLowerCase();
  if (!cleanHost) return false;

  if (raw === '<local>') {
    return !cleanHost.includes('.') || cleanHost === 'localhost' || cleanHost === '::1';
  }

  // IPv4 CIDR match: e.g. 192.168.0.0/16
  if (raw.includes('/')) {
    const [ipStr, prefixStr] = raw.split('/');
    const prefix = Number(prefixStr);
    const targetInt = parseIpv4ToInt(cleanHost);
    const baseInt = parseIpv4ToInt(ipStr);
    if (targetInt !== null && baseInt !== null && Number.isInteger(prefix) && prefix >= 0 && prefix <= 32) {
      const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
      return (targetInt & mask) === (baseInt & mask);
    }
    return false;
  }

  // Strip optional scheme prefix like http://
  let pattern = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');

  // Handle [ipv6]:port or host:port
  let patternHost = pattern;
  let patternPort = '';
  if (pattern.startsWith('[')) {
    const closeIdx = pattern.indexOf(']');
    if (closeIdx > 0) {
      patternHost = pattern.slice(1, closeIdx);
      if (pattern[closeIdx + 1] === ':') {
        patternPort = pattern.slice(closeIdx + 2);
      }
    }
  } else if (pattern.indexOf(':') === pattern.lastIndexOf(':') && pattern.includes(':')) {
    const idx = pattern.indexOf(':');
    patternHost = pattern.slice(0, idx);
    patternPort = pattern.slice(idx + 1);
  }

  if (patternPort && port && String(port) !== patternPort) {
    return false;
  }
  if (patternPort && !port) {
    return false;
  }

  if (patternHost.startsWith('.')) {
    const base = patternHost.slice(1);
    return cleanHost === base || cleanHost.endsWith(`.${base}`);
  }
  if (patternHost.startsWith('*.')) {
    const base = patternHost.slice(2);
    return cleanHost === base || cleanHost.endsWith(`.${base}`);
  }

  const re = new RegExp('^' + patternHost.split('*').map(escapeRegExp).join('.*') + '$', 'i');
  return re.test(cleanHost);
}

export function resolveAutoRules(proxyConfig) {
  const profileMap = new Map();
  for (const p of proxyConfig.profiles || []) {
    profileMap.set(p.id, p);
  }

  const activeProfile = proxyConfig.activeProfileId
    ? profileMap.get(proxyConfig.activeProfileId)
    : null;
  const validActiveProfile = isValidProxyProfile(activeProfile) ? activeProfile : null;

  const compiledRules = [];
  let hasEnabledRules = false;
  let hasProxyRoute = false;

  for (const rule of proxyConfig.rules || []) {
    if (!rule.enabled) continue;
    const matcher = compileRuleMatcher(rule.pattern);
    if (!matcher) continue;

    hasEnabledRules = true;
    const targetProfile = rule.profileId ? profileMap.get(rule.profileId) : validActiveProfile;
    if (isValidProxyProfile(targetProfile)) {
      hasProxyRoute = true;
      compiledRules.push({
        rule,
        matcher,
        directive: formatPacDirective(targetProfile),
        bypassList: targetProfile.bypassList || [],
        profile: targetProfile,
      });
    }
  }

  return {
    hasEnabledRules,
    hasProxyRoute,
    compiledRules,
    defaultDirective: 'DIRECT',
    defaultBypassList: [],
    defaultProfile: null,
  };
}

export function generatePacScript(proxyConfig) {
  const {
    compiledRules,
    defaultDirective,
    defaultBypassList,
  } = resolveAutoRules(proxyConfig);

  const serializedRules = compiledRules.map((item) => ({
    target: item.matcher.target,
    source: item.matcher.source,
    flags: item.matcher.flags,
    directive: item.directive,
    bypassList: item.bypassList,
  }));

  return `// Auto-generated by SwitchyOmega Privacy
function FindProxyForURL(url, host) {
  var RULES = ${JSON.stringify(serializedRules)};
  var DEFAULT_DIRECTIVE = ${JSON.stringify(defaultDirective)};
  var DEFAULT_BYPASS = ${JSON.stringify(defaultBypassList)};

  function normalizeHost(h) {
    if (!h) return '';
    h = String(h).trim().toLowerCase();
    if (h.charAt(0) === '[' && h.charAt(h.length - 1) === ']') {
      h = h.slice(1, -1);
    }
    return h;
  }

  function extractPort(u) {
    var m = /^[a-z][a-z0-9+.-]*:\\/\\/(?:\\[[^\\]]+\\]|[^/:?#]+):(\\d+)/i.exec(u || '');
    return m ? m[1] : '';
  }

  function parseIpv4(ip) {
    var parts = ip.split('.');
    if (parts.length !== 4) return null;
    var num = 0;
    for (var i = 0; i < 4; i++) {
      if (!/^\\d{1,3}$/.test(parts[i])) return null;
      var v = parseInt(parts[i], 10);
      if (v < 0 || v > 255) return null;
      num = (num << 8) | v;
    }
    return num >>> 0;
  }

  function escapeRegex(s) {
    return s.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&');
  }

  function matchBypass(list, h, port) {
    if (!list || !list.length) return false;
    for (var i = 0; i < list.length; i++) {
      var raw = String(list[i] || '').trim().toLowerCase();
      if (!raw) continue;
      if (raw === '<local>') {
        if (h.indexOf('.') === -1 || h === 'localhost' || h === '::1') return true;
        continue;
      }
      if (raw.indexOf('/') !== -1) {
        var sp = raw.split('/');
        var prefix = parseInt(sp[1], 10);
        var tInt = parseIpv4(h);
        var bInt = parseIpv4(sp[0]);
        if (tInt !== null && bInt !== null && !isNaN(prefix) && prefix >= 0 && prefix <= 32) {
          var mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
          if ((tInt & mask) === (bInt & mask)) return true;
        }
        continue;
      }
      var pat = raw.replace(/^[a-z][a-z0-9+.-]*:\\/\\//, '');
      var patHost = pat;
      var patPort = '';
      if (pat.charAt(0) === '[') {
        var closeIdx = pat.indexOf(']');
        if (closeIdx > 0) {
          patHost = pat.slice(1, closeIdx);
          if (pat.charAt(closeIdx + 1) === ':') patPort = pat.slice(closeIdx + 2);
        }
      } else if (pat.indexOf(':') !== -1 && pat.indexOf(':') === pat.lastIndexOf(':')) {
        var cIdx = pat.indexOf(':');
        patHost = pat.slice(0, cIdx);
        patPort = pat.slice(cIdx + 1);
      }
      if (patPort && (!port || port !== patPort)) continue;
      if (patHost.charAt(0) === '.') {
        var b1 = patHost.slice(1);
        if (h === b1 || h.slice(-(b1.length + 1)) === '.' + b1) return true;
        continue;
      }
      if (patHost.slice(0, 2) === '*.') {
        var b2 = patHost.slice(2);
        if (h === b2 || h.slice(-(b2.length + 1)) === '.' + b2) return true;
        continue;
      }
      var re = new RegExp('^' + patHost.split('*').map(escapeRegex).join('.*') + '$', 'i');
      if (re.test(h)) return true;
    }
    return false;
  }

  var cleanHost = normalizeHost(host);
  var port = extractPort(url);

  for (var i = 0; i < RULES.length; i++) {
    var r = RULES[i];
    var re = new RegExp(r.source, r.flags);
    var subject = r.target === 'url' ? url : cleanHost;
    if (re.test(subject)) {
      if (r.directive !== 'DIRECT' && matchBypass(r.bypassList, cleanHost, port)) {
        return 'DIRECT';
      }
      return r.directive;
    }
  }

  if (DEFAULT_DIRECTIVE !== 'DIRECT' && matchBypass(DEFAULT_BYPASS, cleanHost, port)) {
    return 'DIRECT';
  }
  return DEFAULT_DIRECTIVE;
}
`;
}

const MULTI_PART_TLDS = new Set([
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'edu.cn',
  'ac.cn',
  'co.uk',
  'org.uk',
  'ac.uk',
  'co.jp',
  'ne.jp',
  'or.jp',
  'com.hk',
  'com.tw',
  'com.au',
  'co.kr',
  'com.sg',
]);

/**
 * Generate smart 1-click rule pattern candidates for the currently visited hostname.
 * Example:
 * - "www.github.com" -> ["*.github.com", "www.github.com"]
 * - "api.github.com" -> ["*.github.com", "api.github.com"]
 * - "a.b.com.cn"     -> ["*.b.com.cn", "a.b.com.cn"]
 * - "192.168.1.10"   -> ["192.168.1.10"]
 */
export function suggestRulePatterns(hostname) {
  const clean = normalizeHost(String(hostname || '')).toLowerCase();
  if (!clean) return [];

  // IPv4, IPv6, or single-label intranet host
  if (clean.includes(':') || parseIpv4ToInt(clean) !== null || !clean.includes('.')) {
    return [clean];
  }

  const parts = clean.split('.').filter(Boolean);
  if (parts.length < 2) {
    return [clean];
  }

  const lastTwo = parts.slice(-2).join('.');
  const suffixLen = MULTI_PART_TLDS.has(lastTwo) ? 3 : 2;
  const candidates = [];

  if (parts.length >= suffixLen) {
    const baseDomain = parts.slice(-suffixLen).join('.');
    if (baseDomain && (baseDomain !== lastTwo || !MULTI_PART_TLDS.has(lastTwo))) {
      candidates.push(`*.${baseDomain}`);
    }
  }

  if (!candidates.includes(`*.${clean}`) && parts.length > suffixLen && parts[0] !== 'www') {
    candidates.push(`*.${clean}`);
  }
  if (!candidates.includes(clean)) {
    candidates.push(clean);
  }

  return candidates;
}

/**
 * Parse multi-line / comma / semicolon / space separated routing rules for batch adding.
 * Supports comments starting with "#" or "//", preserves "/regex/" lines intact,
 * deduplicates case-insensitively, and separates valid vs invalid patterns.
 */
export function parseBatchRulePatterns(rawText) {
  const text = String(rawText || '');
  const valid = [];
  const invalid = [];
  const seen = new Set();

  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) {
      continue;
    }

    // Keep regex lines intact so spaces/commas inside /.../ are not split
    let tokens;
    if (trimmed.startsWith('/') && trimmed.lastIndexOf('/') > 0) {
      tokens = [trimmed];
    } else {
      // Strip inline comment like "example.com # note"
      const cleaned = trimmed.replace(/\s+#.*$/, '').trim();
      tokens = cleaned.split(/[\s,，;；]+/).filter(Boolean);
    }

    for (const token of tokens) {
      const key = token.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);

      if (compileRuleMatcher(token)) {
        valid.push(token);
      } else {
        invalid.push(token);
      }
    }
  }

  return { valid, invalid };
}

export function testUrlRouting(proxyConfig, rawInput) {
  const input = String(rawInput || '').trim();
  if (!input) {
    return { valid: false, error: '请输入网址或域名' };
  }
  const normalizedUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : `https://${input}`;
  let parsed;
  try {
    parsed = new URL(normalizedUrl);
  } catch {
    return { valid: false, error: '网址格式无效' };
  }

  const host = normalizeHost(parsed.hostname).toLowerCase();
  const port = parsed.port || '';
  const { compiledRules, defaultDirective, defaultBypassList, defaultProfile, hasProxyRoute } =
    resolveAutoRules(proxyConfig);

  if (!hasProxyRoute) {
    return {
      valid: true,
      url: parsed.href,
      host,
      directive: 'SYSTEM',
      matchedRule: null,
      profile: null,
      bypassed: false,
      note: '当前无可用代理规则，自动走系统默认网络',
    };
  }

  for (const item of compiledRules) {
    if (item.matcher.test(parsed.href, host)) {
      const bypassed =
        item.directive !== 'DIRECT' &&
        item.bypassList.some((entry) => matchesBypassEntry(entry, host, port));
      return {
        valid: true,
        url: parsed.href,
        host,
        directive: bypassed ? 'DIRECT' : item.directive,
        matchedRule: item.rule,
        profile: bypassed ? null : item.profile,
        bypassed,
      };
    }
  }

  const bypassed =
    defaultDirective !== 'DIRECT' &&
    defaultBypassList.some((entry) => matchesBypassEntry(entry, host, port));
  return {
    valid: true,
    url: parsed.href,
    host,
    directive: bypassed ? 'DIRECT' : defaultDirective,
    matchedRule: null,
    profile: bypassed ? null : defaultProfile,
    bypassed,
  };
}
