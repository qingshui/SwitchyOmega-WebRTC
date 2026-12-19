export const WEBRTC_SCRIPT_ID = 'privacy-webrtc-block';
export const REFERER_DNR_RULE_ID = 1001;

const ALL_RESOURCE_TYPES = [
  'main_frame',
  'sub_frame',
  'stylesheet',
  'script',
  'image',
  'font',
  'object',
  'xmlhttprequest',
  'ping',
  'media',
  'websocket',
  'other',
];

export function isPrivacyEffective(privacyConfig, proxyEffectiveMode = 'system') {
  if (!privacyConfig) return false;
  if (privacyConfig.scope === 'proxy_only') {
    return proxyEffectiveMode !== 'system' && proxyEffectiveMode !== 'direct';
  }
  return true;
}

async function applyChromeSetting(setting, shouldSet, value) {
  if (!setting || typeof setting.set !== 'function' || typeof setting.clear !== 'function') {
    return { supported: false, applied: false };
  }
  try {
    if (shouldSet) {
      await setting.set({ value, scope: 'regular' });
      return { supported: true, applied: true, value };
    }
    await setting.clear({ scope: 'regular' });
    return { supported: true, applied: false, cleared: true };
  } catch (err) {
    return { supported: true, applied: false, error: err?.message || String(err) };
  }
}

async function syncWebRTCPageScript(scriptingApi, enabled) {
  if (!scriptingApi || typeof scriptingApi.getRegisteredContentScripts !== 'function') {
    return { supported: false, enabled: false };
  }
  try {
    const existing = await scriptingApi.getRegisteredContentScripts({
      ids: [WEBRTC_SCRIPT_ID],
    });
    const isRegistered = Array.isArray(existing) && existing.length > 0;

    if (enabled && !isRegistered) {
      try {
        await scriptingApi.registerContentScripts([
          {
            id: WEBRTC_SCRIPT_ID,
            matches: ['<all_urls>'],
            js: ['content/webrtc-block.js'],
            runAt: 'document_start',
            allFrames: true,
            matchOriginAsFallback: true,
            world: 'MAIN',
          },
        ]);
      } catch (regErr) {
        const recheck = await scriptingApi.getRegisteredContentScripts({
          ids: [WEBRTC_SCRIPT_ID],
        });
        if (!Array.isArray(recheck) || recheck.length === 0) {
          throw regErr;
        }
      }
      return { supported: true, enabled: true };
    }

    if (!enabled && isRegistered) {
      try {
        await scriptingApi.unregisterContentScripts({
          ids: [WEBRTC_SCRIPT_ID],
        });
      } catch (unregErr) {
        const recheck = await scriptingApi.getRegisteredContentScripts({
          ids: [WEBRTC_SCRIPT_ID],
        });
        if (Array.isArray(recheck) && recheck.length > 0) {
          throw unregErr;
        }
      }
      return { supported: true, enabled: false };
    }

    return { supported: true, enabled };
  } catch (err) {
    return { supported: true, enabled: false, error: err?.message || String(err) };
  }
}

async function syncRefererDnrRule(dnrApi, enableThirdPartyStrip) {
  if (!dnrApi || typeof dnrApi.updateDynamicRules !== 'function') {
    return { supported: false, enabled: false };
  }
  try {
    if (enableThirdPartyStrip) {
      await dnrApi.updateDynamicRules({
        removeRuleIds: [REFERER_DNR_RULE_ID],
        addRules: [
          {
            id: REFERER_DNR_RULE_ID,
            priority: 1,
            action: {
              type: 'modifyHeaders',
              requestHeaders: [
                {
                  header: 'Referer',
                  operation: 'remove',
                },
              ],
            },
            condition: {
              domainType: 'thirdParty',
              resourceTypes: ALL_RESOURCE_TYPES,
            },
          },
        ],
      });
      return { supported: true, enabled: true };
    }

    await dnrApi.updateDynamicRules({
      removeRuleIds: [REFERER_DNR_RULE_ID],
    });
    return { supported: true, enabled: false };
  } catch (err) {
    return { supported: true, enabled: false, error: err?.message || String(err) };
  }
}

export async function applyPrivacyConfig(
  privacyConfig,
  {
    proxyEffectiveMode = 'system',
    privacyApi = chrome.privacy,
    scriptingApi = chrome.scripting,
    dnrApi = chrome.declarativeNetRequest,
  } = {}
) {
  const active = isPrivacyEffective(privacyConfig, proxyEffectiveMode);

  const webrtcPolicy = privacyConfig?.webRTCIPHandlingPolicy || 'default';
  const setWebrtcPolicy = active && webrtcPolicy !== 'default';

  const setNetworkPredictionOff = active && Boolean(privacyConfig?.disableNetworkPrediction);
  const setHyperlinkAuditOff = active && Boolean(privacyConfig?.disableHyperlinkAuditing);
  const setDntOn = active && Boolean(privacyConfig?.enableDoNotTrack);
  const setBlockThirdPartyCookies = active && Boolean(privacyConfig?.blockThirdPartyCookies);

  const refererPolicy = privacyConfig?.refererPolicy || 'default';
  const setRefererOff = active && refererPolicy === 'disable';
  const setRefererThirdPartyStrip = active && refererPolicy === 'third_party';

  const setWebrtcPageBlock = active && Boolean(privacyConfig?.blockWebRTCPageApi);

  const [
    webRTCIPHandlingPolicy,
    networkPredictionEnabled,
    hyperlinkAuditingEnabled,
    doNotTrackEnabled,
    thirdPartyCookiesAllowed,
    referrersEnabled,
    webRTCPageScript,
    refererDnrRule,
  ] = await Promise.all([
    applyChromeSetting(privacyApi?.network?.webRTCIPHandlingPolicy, setWebrtcPolicy, webrtcPolicy),
    applyChromeSetting(privacyApi?.network?.networkPredictionEnabled, setNetworkPredictionOff, false),
    applyChromeSetting(privacyApi?.websites?.hyperlinkAuditingEnabled, setHyperlinkAuditOff, false),
    applyChromeSetting(privacyApi?.websites?.doNotTrackEnabled, setDntOn, true),
    applyChromeSetting(privacyApi?.websites?.thirdPartyCookiesAllowed, setBlockThirdPartyCookies, false),
    applyChromeSetting(privacyApi?.websites?.referrersEnabled, setRefererOff, false),
    syncWebRTCPageScript(scriptingApi, setWebrtcPageBlock),
    syncRefererDnrRule(dnrApi, setRefererThirdPartyStrip),
  ]);

  return {
    active,
    scope: privacyConfig?.scope || 'always',
    results: {
      webRTCIPHandlingPolicy,
      networkPredictionEnabled,
      hyperlinkAuditingEnabled,
      doNotTrackEnabled,
      thirdPartyCookiesAllowed,
      referrersEnabled,
      webRTCPageScript,
      refererDnrRule,
    },
  };
}

async function readChromeSetting(setting) {
  if (!setting || typeof setting.get !== 'function') {
    return { supported: false };
  }
  try {
    const info = await setting.get({});
    return {
      supported: true,
      value: info?.value,
      levelOfControl: info?.levelOfControl || 'unknown',
    };
  } catch (err) {
    return { supported: true, error: err?.message || String(err) };
  }
}

export async function inspectPrivacyStatus({
  privacyApi = chrome.privacy,
  scriptingApi = chrome.scripting,
  dnrApi = chrome.declarativeNetRequest,
} = {}) {
  const [
    webRTCIPHandlingPolicy,
    networkPredictionEnabled,
    hyperlinkAuditingEnabled,
    doNotTrackEnabled,
    thirdPartyCookiesAllowed,
    referrersEnabled,
    scripts,
    dnrRules,
  ] = await Promise.all([
    readChromeSetting(privacyApi?.network?.webRTCIPHandlingPolicy),
    readChromeSetting(privacyApi?.network?.networkPredictionEnabled),
    readChromeSetting(privacyApi?.websites?.hyperlinkAuditingEnabled),
    readChromeSetting(privacyApi?.websites?.doNotTrackEnabled),
    readChromeSetting(privacyApi?.websites?.thirdPartyCookiesAllowed),
    readChromeSetting(privacyApi?.websites?.referrersEnabled),
    scriptingApi?.getRegisteredContentScripts
      ? scriptingApi.getRegisteredContentScripts({ ids: [WEBRTC_SCRIPT_ID] }).catch(() => [])
      : Promise.resolve([]),
    dnrApi?.getDynamicRules ? dnrApi.getDynamicRules().catch(() => []) : Promise.resolve([]),
  ]);

  return {
    webRTCIPHandlingPolicy,
    networkPredictionEnabled,
    hyperlinkAuditingEnabled,
    doNotTrackEnabled,
    thirdPartyCookiesAllowed,
    referrersEnabled,
    webRTCPageScriptActive: Array.isArray(scripts) && scripts.some((s) => s.id === WEBRTC_SCRIPT_ID),
    refererThirdPartyStripActive:
      Array.isArray(dnrRules) && dnrRules.some((r) => r.id === REFERER_DNR_RULE_ID),
  };
}
