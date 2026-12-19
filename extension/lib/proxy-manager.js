import { isValidProxyProfile, normalizeHost, parsePort } from './config.js';
import { generatePacScript, resolveAutoRules } from './pac-generator.js';

/**
 * Determine the exact Chrome proxy settings action for a given proxyConfig.
 * Supports two modes:
 * - 'all': Force all websites through the active proxy (ignores bypassList).
 * - 'auto': Route by configured rules; if no rules are configured, keep the original system network.
 * In either mode, if no valid proxy server is available, safely fall back to the original system network.
 */
export function resolveProxyPlan(proxyConfig) {
  const enabled = proxyConfig?.enabled !== false;
  const mode = proxyConfig?.mode || 'auto';
  const profiles = Array.isArray(proxyConfig?.profiles) ? proxyConfig.profiles : [];
  const activeProfile = proxyConfig?.activeProfileId
    ? profiles.find((p) => p.id === proxyConfig.activeProfileId) || null
    : null;

  if (!enabled) {
    return {
      action: 'set',
      effectiveMode: 'direct',
      disabled: true,
      fallback: false,
      reason: 'proxy_disabled',
      activeProfile: isValidProxyProfile(activeProfile) ? activeProfile : null,
      activeRuleCount: 0,
      chromeProxyValue: {
        mode: 'direct',
      },
    };
  }

  if (mode === 'all') {
    if (!isValidProxyProfile(activeProfile)) {
      return {
        action: 'clear',
        effectiveMode: 'system',
        disabled: false,
        fallback: true,
        reason: 'no_valid_proxy',
        activeProfile: null,
        chromeProxyValue: null,
      };
    }

    const forceIncludeLoopback = Boolean(proxyConfig?.forceIncludeLoopback);
    return {
      action: 'set',
      effectiveMode: 'all',
      disabled: false,
      fallback: false,
      reason: 'all_proxy',
      activeProfile,
      forceIncludeLoopback,
      chromeProxyValue: {
        mode: 'fixed_servers',
        rules: {
          singleProxy: {
            scheme: activeProfile.scheme,
            host: normalizeHost(activeProfile.host),
            port: parsePort(activeProfile.port),
          },
          // Empty bypassList forces all websites through proxy; <-loopback> also proxies localhost/127.0.0.1
          bypassList: forceIncludeLoopback ? ['<-loopback>'] : [],
        },
      },
    };
  }

  if (mode === 'auto') {
    const resolved = resolveAutoRules(proxyConfig);
    if (!resolved.hasEnabledRules) {
      return {
        action: 'clear',
        effectiveMode: 'system',
        disabled: false,
        fallback: false,
        reason: 'no_rules_original_network',
        activeProfile: isValidProxyProfile(activeProfile) ? activeProfile : null,
        activeRuleCount: 0,
        chromeProxyValue: null,
      };
    }

    if (!resolved.hasProxyRoute) {
      return {
        action: 'clear',
        effectiveMode: 'system',
        disabled: false,
        fallback: true,
        reason: 'no_valid_proxy_in_auto',
        activeProfile: isValidProxyProfile(activeProfile) ? activeProfile : null,
        activeRuleCount: 0,
        chromeProxyValue: null,
      };
    }

    const pacScript = generatePacScript(proxyConfig);
    return {
      action: 'set',
      effectiveMode: 'auto',
      disabled: false,
      fallback: false,
      reason: 'auto_rules',
      activeProfile: isValidProxyProfile(activeProfile) ? activeProfile : null,
      activeRuleCount: resolved.compiledRules.length,
      chromeProxyValue: {
        mode: 'pac_script',
        pacScript: {
          data: pacScript,
          mandatory: true,
        },
      },
    };
  }

  return {
    action: 'clear',
    effectiveMode: 'system',
    disabled: false,
    fallback: true,
    reason: 'unknown_mode',
    activeProfile: null,
    chromeProxyValue: null,
  };
}

export async function applyProxyConfig(proxyConfig, proxySettingsApi = chrome.proxy.settings) {
  const plan = resolveProxyPlan(proxyConfig);
  if (plan.action === 'clear') {
    await proxySettingsApi.clear({ scope: 'regular' });
  } else {
    await proxySettingsApi.set({
      value: plan.chromeProxyValue,
      scope: 'regular',
    });
  }
  return plan;
}

/**
 * Find matching HTTP/HTTPS credentials for a proxy auth challenge.
 */
export function findProxyCredentials(proxyConfig, challenger) {
  if (proxyConfig?.enabled === false) return null;
  if (!challenger || !proxyConfig?.profiles?.length) return null;
  const targetHost = normalizeHost(challenger.host).toLowerCase();
  const targetPort = parsePort(challenger.port);
  if (!targetHost || targetPort === null) return null;

  // Prefer active profile first if it matches host & port
  const orderedProfiles = [...proxyConfig.profiles].sort((a, b) => {
    if (a.id === proxyConfig.activeProfileId) return -1;
    if (b.id === proxyConfig.activeProfileId) return 1;
    return 0;
  });

  for (const profile of orderedProfiles) {
    if (!isValidProxyProfile(profile)) continue;
    if (profile.scheme !== 'http' && profile.scheme !== 'https') continue;
    if (!profile.username) continue;
    if (
      normalizeHost(profile.host).toLowerCase() === targetHost &&
      parsePort(profile.port) === targetPort
    ) {
      return {
        username: profile.username,
        password: profile.password || '',
      };
    }
  }
  return null;
}

/**
 * Create an asyncBlocking listener for chrome.webRequest.onAuthRequired
 * with protection against infinite retry loops when credentials are rejected.
 */
export function createProxyAuthController(getConfig) {
  const attempted = new Map();
  const MAX_TRACKED = 500;

  function pruneOldAttempts() {
    if (attempted.size <= MAX_TRACKED) return;
    const now = Date.now();
    for (const [reqId, ts] of attempted.entries()) {
      if (now - ts > 60_000 || attempted.size > MAX_TRACKED) {
        attempted.delete(reqId);
      }
    }
  }

  function clearRequest(requestId) {
    const prefix = `${requestId}:`;
    for (const key of attempted.keys()) {
      if (key.startsWith(prefix)) {
        attempted.delete(key);
      }
    }
  }

  function handleAuthRequired(details, callback) {
    if (!details?.isProxy) {
      callback({});
      return;
    }

    const attemptKey = `${details.requestId}:${details.challenger?.host}:${details.challenger?.port}`;
    if (attempted.has(attemptKey)) {
      // Already attempted once for this request; avoid infinite retry loop
      callback({});
      return;
    }

    Promise.resolve()
      .then(() => getConfig())
      .then((config) => {
        const creds = findProxyCredentials(config?.proxy, details.challenger);
        if (!creds) {
          callback({});
          return;
        }
        attempted.set(attemptKey, Date.now());
        pruneOldAttempts();
        callback({
          authCredentials: {
            username: creds.username,
            password: creds.password,
          },
        });
      })
      .catch(() => {
        callback({});
      });
  }

  return {
    handleAuthRequired,
    clearRequest,
  };
}
