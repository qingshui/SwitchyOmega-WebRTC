import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';

import { createDefaultConfig } from '../extension/lib/config.js';
import {
  REFERER_DNR_RULE_ID,
  WEBRTC_SCRIPT_ID,
  applyPrivacyConfig,
  inspectPrivacyStatus,
} from '../extension/lib/privacy-manager.js';

function createMockSetting(defaultVal) {
  let value = defaultVal;
  let levelOfControl = 'controllable_by_this_extension';
  const history = [];

  return {
    history,
    async set({ value: nextVal }) {
      value = nextVal;
      levelOfControl = 'controlled_by_this_extension';
      history.push({ op: 'set', value: nextVal });
    },
    async clear() {
      value = defaultVal;
      levelOfControl = 'controllable_by_this_extension';
      history.push({ op: 'clear' });
    },
    async get() {
      return { value, levelOfControl };
    },
  };
}

function createMockPrivacyApis() {
  const privacyApi = {
    network: {
      webRTCIPHandlingPolicy: createMockSetting('default'),
      networkPredictionEnabled: createMockSetting(true),
    },
    websites: {
      hyperlinkAuditingEnabled: createMockSetting(true),
      doNotTrackEnabled: createMockSetting(false),
      thirdPartyCookiesAllowed: createMockSetting(true),
      referrersEnabled: createMockSetting(true),
    },
  };

  let registeredScripts = [];
  const scriptingApi = {
    async getRegisteredContentScripts({ ids } = {}) {
      if (!ids) return [...registeredScripts];
      return registeredScripts.filter((s) => ids.includes(s.id));
    },
    async registerContentScripts(scripts) {
      registeredScripts.push(...scripts);
    },
    async unregisterContentScripts({ ids }) {
      registeredScripts = registeredScripts.filter((s) => !ids.includes(s.id));
    },
  };

  let dynamicRules = [];
  const dnrApi = {
    async updateDynamicRules({ removeRuleIds = [], addRules = [] }) {
      dynamicRules = dynamicRules.filter((r) => !removeRuleIds.includes(r.id));
      dynamicRules.push(...addRules);
    },
    async getDynamicRules() {
      return [...dynamicRules];
    },
  };

  return { privacyApi, scriptingApi, dnrApi };
}

test('default privacy config blocks WebRTC UDP leaks, DNS prediction, hyperlink auditing, and enables DNT', async () => {
  const config = createDefaultConfig();
  const apis = createMockPrivacyApis();

  const applied = await applyPrivacyConfig(config.privacy, {
    proxyEffectiveMode: 'system',
    ...apis,
  });
  assert.equal(applied.active, true);

  const status = await inspectPrivacyStatus(apis);
  assert.equal(status.webRTCIPHandlingPolicy.value, 'disable_non_proxied_udp');
  assert.equal(status.webRTCIPHandlingPolicy.levelOfControl, 'controlled_by_this_extension');
  assert.equal(status.networkPredictionEnabled.value, false);
  assert.equal(status.hyperlinkAuditingEnabled.value, false);
  assert.equal(status.doNotTrackEnabled.value, true);
  // Independent switches default to off so logins/hotlinks aren't broken unexpectedly
  assert.equal(status.thirdPartyCookiesAllowed.value, true);
  assert.equal(status.referrersEnabled.value, true);
  assert.equal(status.webRTCPageScriptActive, false);
  assert.equal(status.refererThirdPartyStripActive, false);
});

test('strict privacy toggles register MAIN-world WebRTC blocker, third-party Referer DNR rule, and block 3P cookies', async () => {
  const apis = createMockPrivacyApis();
  const strictPrivacy = {
    scope: 'always',
    webRTCIPHandlingPolicy: 'disable_non_proxied_udp',
    blockWebRTCPageApi: true,
    disableNetworkPrediction: true,
    disableHyperlinkAuditing: true,
    enableDoNotTrack: true,
    refererPolicy: 'third_party',
    blockThirdPartyCookies: true,
  };

  await applyPrivacyConfig(strictPrivacy, { proxyEffectiveMode: 'system', ...apis });

  const status = await inspectPrivacyStatus(apis);
  assert.equal(status.webRTCPageScriptActive, true);
  assert.equal(status.refererThirdPartyStripActive, true);
  assert.equal(status.referrersEnabled.value, true);
  assert.equal(status.thirdPartyCookiesAllowed.value, false);

  const scripts = await apis.scriptingApi.getRegisteredContentScripts();
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0].id, WEBRTC_SCRIPT_ID);
  assert.equal(scripts[0].world, 'MAIN');
  assert.equal(scripts[0].allFrames, true);
  assert.equal(scripts[0].runAt, 'document_start');

  const rules = await apis.dnrApi.getDynamicRules();
  assert.equal(rules.length, 1);
  assert.equal(rules[0].id, REFERER_DNR_RULE_ID);
  assert.equal(rules[0].condition.domainType, 'thirdParty');

  // Switch Referer to global disable -> removes DNR rule and sets referrersEnabled=false
  await applyPrivacyConfig(
    { ...strictPrivacy, refererPolicy: 'disable', blockWebRTCPageApi: false },
    { proxyEffectiveMode: 'system', ...apis }
  );
  const status2 = await inspectPrivacyStatus(apis);
  assert.equal(status2.refererThirdPartyStripActive, false);
  assert.equal(status2.referrersEnabled.value, false);
  assert.equal(status2.webRTCPageScriptActive, false);
});

test('privacy scope proxy_only clears protections on system network and enables them when proxy is active', async () => {
  const apis = createMockPrivacyApis();
  const privacyConfig = {
    scope: 'proxy_only',
    webRTCIPHandlingPolicy: 'disable_non_proxied_udp',
    blockWebRTCPageApi: true,
    disableNetworkPrediction: true,
    disableHyperlinkAuditing: true,
    enableDoNotTrack: true,
    refererPolicy: 'third_party',
    blockThirdPartyCookies: true,
  };

  // On system network -> cleared
  const resSystem = await applyPrivacyConfig(privacyConfig, {
    proxyEffectiveMode: 'system',
    ...apis,
  });
  assert.equal(resSystem.active, false);
  const statusSystem = await inspectPrivacyStatus(apis);
  assert.equal(statusSystem.webRTCIPHandlingPolicy.value, 'default');
  assert.equal(statusSystem.webRTCPageScriptActive, false);
  assert.equal(statusSystem.refererThirdPartyStripActive, false);
  assert.equal(statusSystem.thirdPartyCookiesAllowed.value, true);

  // When proxy master switch is disabled ('direct' mode) -> cleared
  const resDirect = await applyPrivacyConfig(privacyConfig, {
    proxyEffectiveMode: 'direct',
    ...apis,
  });
  assert.equal(resDirect.active, false);

  // When proxy becomes active ('all' mode) -> enforced
  const resAll = await applyPrivacyConfig(privacyConfig, {
    proxyEffectiveMode: 'all',
    ...apis,
  });
  assert.equal(resAll.active, true);
  const statusAll = await inspectPrivacyStatus(apis);
  assert.equal(statusAll.webRTCIPHandlingPolicy.value, 'disable_non_proxied_udp');
  assert.equal(statusAll.webRTCPageScriptActive, true);
  assert.equal(statusAll.refererThirdPartyStripActive, true);
  assert.equal(statusAll.thirdPartyCookiesAllowed.value, false);
});

test('webrtc-block.js disables RTCPeerConnection globals and makes them non-writable', async () => {
  const scriptSrc = await fs.readFile(
    new URL('../extension/content/webrtc-block.js', import.meta.url),
    'utf8'
  );

  const sandbox = {
    RTCPeerConnection: function FakeRTC() {},
    webkitRTCPeerConnection: function FakeWebkitRTC() {},
    mozRTCPeerConnection: function FakeMozRTC() {},
    RTCDataChannel: function FakeDC() {},
    RTCSessionDescription: function FakeSDP() {},
    RTCIceCandidate: function FakeICE() {},
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(scriptSrc, sandbox);

  assert.equal(sandbox.RTCPeerConnection, undefined);
  assert.equal(sandbox.webkitRTCPeerConnection, undefined);
  assert.equal(sandbox.mozRTCPeerConnection, undefined);
  assert.equal(sandbox.RTCDataChannel, undefined);
  assert.equal(sandbox.RTCSessionDescription, undefined);
  assert.equal(sandbox.RTCIceCandidate, undefined);

  // Page script attempting to restore RTCPeerConnection should fail in strict mode
  assert.throws(() => {
    vm.runInContext('"use strict"; globalThis.RTCPeerConnection = function() {};', sandbox);
  });
});
