import {
  DEFAULT_BYPASS_LIST,
  generateId,
  isIpAddress,
  isValidProxyProfile,
  parseProxyInput,
} from '../lib/config.js';
import { suggestRulePatterns } from '../lib/pac-generator.js';
import { isPrivacyEffective } from '../lib/privacy-manager.js';
import {
  FAILED_DOMAINS_SESSION_KEY,
  findMatchingEnabledRule,
  formatResourceTypeLabel,
} from '../lib/failed-domains.js';

let currentConfig = null;
let currentProxyPlan = null;
let currentProxyControl = null;
let currentProxyError = null;
let currentTabId = null;
let currentTabHost = '';
let siteCandidates = [];
let siteFeedbackTimer = null;
let currentFailedDomains = [];
let failedFeedbackTimer = null;
const failedPatternSelections = new Map();

const els = {
  statusPill: document.getElementById('statusPill'),
  statusSubtitle: document.getElementById('statusSubtitle'),
  masterSwitchCard: document.getElementById('masterSwitchCard'),
  masterSwitchState: document.getElementById('masterSwitchState'),
  masterSwitchDesc: document.getElementById('masterSwitchDesc'),
  toggleProxyEnabled: document.getElementById('toggleProxyEnabled'),
  controlAlert: document.getElementById('controlAlert'),
  proxyErrorAlert: document.getElementById('proxyErrorAlert'),
  fallbackAlert: document.getElementById('fallbackAlert'),
  proxyModeCard: document.getElementById('proxyModeCard'),
  proxyDisabledTag: document.getElementById('proxyDisabledTag'),
  modeTabs: Array.from(document.querySelectorAll('.mode-tab')),
  allHintBox: document.getElementById('allHintBox'),
  autoHintBox: document.getElementById('autoHintBox'),
  toggleForceLoopback: document.getElementById('toggleForceLoopback'),
  profileList: document.getElementById('profileList'),
  emptyProfileBox: document.getElementById('emptyProfileBox'),
  quickProxyForm: document.getElementById('quickProxyForm'),
  quickProxyInput: document.getElementById('quickProxyInput'),
  quickProxyHint: document.getElementById('quickProxyHint'),
  siteCard: document.getElementById('siteCard'),
  siteRuleStatus: document.getElementById('siteRuleStatus'),
  siteHost: document.getElementById('siteHost'),
  sitePatternSelect: document.getElementById('sitePatternSelect'),
  siteAddProxyBtn: document.getElementById('siteAddProxyBtn'),
  siteRemoveRuleBtn: document.getElementById('siteRemoveRuleBtn'),
  siteFeedback: document.getElementById('siteFeedback'),
  failedDomainsCard: document.getElementById('failedDomainsCard'),
  failedDomainsCount: document.getElementById('failedDomainsCount'),
  failedAddAllBtn: document.getElementById('failedAddAllBtn'),
  failedReloadBtn: document.getElementById('failedReloadBtn'),
  failedClearBtn: document.getElementById('failedClearBtn'),
  failedDomainsEmpty: document.getElementById('failedDomainsEmpty'),
  failedDomainsList: document.getElementById('failedDomainsList'),
  failedDomainsFeedback: document.getElementById('failedDomainsFeedback'),
  privacyScopeBadge: document.getElementById('privacyScopeBadge'),
  webrtcPolicySelect: document.getElementById('webrtcPolicySelect'),
  toggleWebrtcPage: document.getElementById('toggleWebrtcPage'),
  toggleNetPred: document.getElementById('toggleNetPred'),
  togglePing: document.getElementById('togglePing'),
  toggleReferer: document.getElementById('toggleReferer'),
  toggleThirdPartyCookie: document.getElementById('toggleThirdPartyCookie'),
  openOptionsBtn: document.getElementById('openOptionsBtn'),
};

function sendMessage(payload) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(payload, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (!response?.ok) {
        reject(new Error(response?.error || '操作失败'));
        return;
      }
      resolve(response);
    });
  });
}

function showSiteFeedback(text) {
  els.siteFeedback.textContent = text;
  els.siteFeedback.classList.remove('hidden');
  clearTimeout(siteFeedbackTimer);
  siteFeedbackTimer = setTimeout(() => {
    els.siteFeedback.classList.add('hidden');
  }, 2600);
}

function showFailedFeedback(text) {
  els.failedDomainsFeedback.textContent = text;
  els.failedDomainsFeedback.classList.remove('hidden');
  clearTimeout(failedFeedbackTimer);
  failedFeedbackTimer = setTimeout(() => {
    els.failedDomainsFeedback.classList.add('hidden');
  }, 3200);
}

async function detectActiveTabHost() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const activeTab = tabs?.[0];
    currentTabId = typeof activeTab?.id === 'number' ? activeTab.id : null;
    const urlStr = activeTab?.url || '';
    if (!urlStr || !/^https?:\/\//i.test(urlStr)) {
      currentTabHost = '';
      siteCandidates = [];
      return;
    }
    const parsed = new URL(urlStr);
    currentTabHost = parsed.hostname.toLowerCase();
    siteCandidates = suggestRulePatterns(currentTabHost);
  } catch {
    currentTabId = null;
    currentTabHost = '';
    siteCandidates = [];
  }
}

function renderStatus() {
  const plan = currentProxyPlan;
  const control = currentProxyControl;
  const proxyEnabled = currentConfig?.proxy?.enabled !== false;

  els.toggleProxyEnabled.checked = proxyEnabled;
  els.masterSwitchCard.classList.toggle('is-off', !proxyEnabled);
  els.proxyModeCard.classList.toggle('card-muted', !proxyEnabled);
  els.proxyDisabledTag.classList.toggle('hidden', proxyEnabled);

  els.masterSwitchState.className = 'pill ' + (proxyEnabled ? 'pill-auto' : 'pill-system');
  els.masterSwitchState.textContent = proxyEnabled ? '已开启' : '已关闭';

  if (!proxyEnabled) {
    els.masterSwitchDesc.textContent = '代理已关闭，所有网站强制直连（不走插件与系统代理）';
  } else if (plan?.effectiveMode === 'all' && plan.activeProfile) {
    els.masterSwitchDesc.textContent = `全部代理生效中 · ${plan.activeProfile.name}`;
  } else if (plan?.effectiveMode === 'auto') {
    els.masterSwitchDesc.textContent = `自动路由生效中 · ${plan.activeRuleCount || 0} 条规则`;
  } else if (plan?.fallback) {
    els.masterSwitchDesc.textContent = '已开启，等待添加有效代理服务器';
  } else {
    els.masterSwitchDesc.textContent = '已开启，未配置规则时走原来网络';
  }

  if (
    control?.levelOfControl === 'controlled_by_other_extensions' ||
    control?.levelOfControl === 'not_controllable'
  ) {
    els.controlAlert.textContent =
      control.levelOfControl === 'not_controllable'
        ? '浏览器代理设置受系统策略限制，扩展无法修改。'
        : '其他浏览器扩展正在控制代理设置，请禁用冲突扩展。';
    els.controlAlert.classList.remove('hidden');
  } else if (!proxyEnabled && control?.value?.mode && control.value.mode !== 'direct') {
    els.controlAlert.textContent = `代理关闭未完全生效（当前浏览器代理模式仍为 ${control.value.mode}），请检查冲突扩展或重载扩展后重试。`;
    els.controlAlert.classList.remove('hidden');
  } else {
    els.controlAlert.classList.add('hidden');
  }

  if (currentProxyError && proxyEnabled) {
    els.proxyErrorAlert.textContent = `代理连接错误（${currentProxyError.code}）：${currentProxyError.hint}`;
    els.proxyErrorAlert.classList.remove('hidden');
  } else {
    els.proxyErrorAlert.classList.add('hidden');
  }

  if (plan?.fallback && proxyEnabled) {
    els.fallbackAlert.textContent =
      plan.reason === 'no_valid_proxy_in_auto'
        ? '已配置代理规则，但尚未添加有效代理服务器，当前自动使用原来网络。'
        : '尚未配置有效代理服务器，已自动使用原来网络。';
    els.fallbackAlert.classList.remove('hidden');
  } else {
    els.fallbackAlert.classList.add('hidden');
  }

  els.statusPill.className = 'pill';
  if (plan?.disabled || !proxyEnabled) {
    els.statusPill.classList.add('pill-system');
    els.statusPill.textContent = '代理已关';
    els.statusSubtitle.textContent = '代理总开关已关闭 · 已强制直连';
  } else if (plan?.effectiveMode === 'all' && plan.activeProfile) {
    els.statusPill.classList.add('pill-force');
    els.statusPill.textContent = '全部代理';
    const p = plan.activeProfile;
    els.statusSubtitle.textContent = `全部网站走代理 · ${p.scheme}://${p.host}:${p.port}`;
  } else if (plan?.effectiveMode === 'auto') {
    els.statusPill.classList.add('pill-auto');
    els.statusPill.textContent = '自动路由';
    els.statusSubtitle.textContent = `已启用 ${plan.activeRuleCount || 0} 条路由规则`;
  } else if (plan?.fallback) {
    els.statusPill.classList.add('pill-warn');
    els.statusPill.textContent = '原来网络';
    els.statusSubtitle.textContent = '无有效代理，已自动回退原来网络';
  } else {
    els.statusPill.classList.add('pill-system');
    els.statusPill.textContent = '原来网络';
    els.statusSubtitle.textContent = '未配置规则，遵循原来网络';
  }
}

function renderModeAndProfiles() {
  const proxy = currentConfig.proxy;
  for (const tab of els.modeTabs) {
    tab.classList.toggle('active', tab.dataset.mode === proxy.mode);
  }

  els.allHintBox.classList.toggle('hidden', proxy.mode !== 'all');
  els.toggleForceLoopback.checked = Boolean(proxy.forceIncludeLoopback);

  const showNoRulesHint =
    proxy.enabled !== false &&
    proxy.mode === 'auto' &&
    currentProxyPlan?.effectiveMode === 'system' &&
    !currentProxyPlan?.fallback;
  els.autoHintBox.classList.toggle('hidden', !showNoRulesHint);

  const profiles = proxy.profiles || [];
  els.profileList.innerHTML = '';

  if (profiles.length === 0) {
    els.emptyProfileBox.classList.remove('hidden');
    return;
  }
  els.emptyProfileBox.classList.add('hidden');

  for (const profile of profiles) {
    const valid = isValidProxyProfile(profile);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'profile-item';
    if (profile.id === proxy.activeProfileId) {
      btn.classList.add('selected');
    }

    const left = document.createElement('div');
    const nameEl = document.createElement('div');
    nameEl.className = 'profile-name';
    nameEl.textContent = profile.name;

    const endpointEl = document.createElement('div');
    endpointEl.className = 'profile-endpoint mono';
    endpointEl.textContent = valid
      ? `${profile.scheme}://${profile.host}:${profile.port}`
      : '配置不完整（需填写主机和端口）';

    left.appendChild(nameEl);
    left.appendChild(endpointEl);

    const badge = document.createElement('span');
    badge.className =
      'pill ' +
      (!valid
        ? 'pill-warn'
        : profile.id === proxy.activeProfileId
          ? proxy.mode === 'all'
            ? 'pill-force'
            : 'pill-fixed'
          : 'pill-system');
    badge.textContent = !valid ? '无效' : profile.id === proxy.activeProfileId ? '当前' : '选用';

    btn.appendChild(left);
    btn.appendChild(badge);
    btn.addEventListener('click', () => selectProfile(profile.id));
    els.profileList.appendChild(btn);
  }
}

function findExistingSiteRule(pattern) {
  const rules = currentConfig?.proxy?.rules || [];
  const lower = String(pattern || '').toLowerCase();
  return rules.find((r) => r.pattern.toLowerCase() === lower) || null;
}

function renderSiteQuickActions() {
  if (!currentTabHost || siteCandidates.length === 0) {
    els.siteCard.classList.add('hidden');
    return;
  }

  els.siteCard.classList.remove('hidden');
  els.siteHost.textContent = currentTabHost;

  // Populate pattern selector once or keep current selection if still valid
  const prevValue = els.sitePatternSelect.value;
  els.sitePatternSelect.innerHTML = '';
  for (const cand of siteCandidates) {
    const opt = document.createElement('option');
    opt.value = cand;
    opt.textContent = cand;
    els.sitePatternSelect.appendChild(opt);
  }
  const matchedExisting = siteCandidates.find((c) => findExistingSiteRule(c));
  if (prevValue && siteCandidates.includes(prevValue)) {
    els.sitePatternSelect.value = prevValue;
  } else if (matchedExisting) {
    els.sitePatternSelect.value = matchedExisting;
  } else {
    els.sitePatternSelect.value = siteCandidates[0];
  }

  const selectedPattern = els.sitePatternSelect.value;
  const existing = findExistingSiteRule(selectedPattern);
  const isActiveRule = Boolean(existing && existing.enabled !== false);

  els.siteRuleStatus.className = 'pill';
  if (isActiveRule) {
    els.siteRuleStatus.classList.add('pill-fixed');
    els.siteRuleStatus.textContent = '已走代理';
    els.siteAddProxyBtn.classList.add('hidden');
    els.siteRemoveRuleBtn.classList.remove('hidden');
  } else {
    els.siteRuleStatus.classList.add('pill-system');
    els.siteRuleStatus.textContent = '默认直连';
    els.siteAddProxyBtn.classList.remove('hidden');
    els.siteRemoveRuleBtn.classList.add('hidden');
  }
}

function renderPrivacy() {
  const privacy = currentConfig.privacy;
  const effective = isPrivacyEffective(privacy, currentProxyPlan?.effectiveMode || 'system');

  els.privacyScopeBadge.className = 'pill ' + (effective ? 'pill-auto' : 'pill-warn');
  if (privacy.scope === 'proxy_only') {
    els.privacyScopeBadge.textContent = effective ? '代理期生效' : '等待代理开启';
  } else {
    els.privacyScopeBadge.textContent = '全局生效';
  }

  els.webrtcPolicySelect.value = privacy.webRTCIPHandlingPolicy;
  els.toggleWebrtcPage.checked = Boolean(privacy.blockWebRTCPageApi);
  els.toggleNetPred.checked = Boolean(privacy.disableNetworkPrediction);
  els.togglePing.checked = Boolean(privacy.disableHyperlinkAuditing);
  els.toggleReferer.checked = privacy.refererPolicy !== 'default';
  els.toggleThirdPartyCookie.checked = Boolean(privacy.blockThirdPartyCookies);
}

function renderFailedDomains() {
  const list = currentFailedDomains || [];
  const rules = currentConfig?.proxy?.rules || [];

  els.failedDomainsCount.className = 'pill ' + (list.length > 0 ? 'pill-danger' : 'pill-system');
  els.failedDomainsCount.textContent = `${list.length}`;

  if (list.length === 0) {
    els.failedDomainsEmpty.classList.remove('hidden');
    els.failedDomainsList.classList.add('hidden');
    els.failedDomainsList.innerHTML = '';
    els.failedAddAllBtn.classList.add('hidden');
    els.failedReloadBtn.classList.add('hidden');
    els.failedClearBtn.classList.add('hidden');
    return;
  }

  els.failedDomainsEmpty.classList.add('hidden');
  els.failedDomainsList.classList.remove('hidden');
  els.failedReloadBtn.classList.toggle('hidden', currentTabId === null);
  els.failedClearBtn.classList.remove('hidden');

  els.failedDomainsList.innerHTML = '';
  let unmatchedCount = 0;

  for (const item of list) {
    const matchedRule = findMatchingEnabledRule(rules, item.host, item.sampleUrl);
    if (!matchedRule) {
      unmatchedCount += 1;
    }

    const candidates = suggestRulePatterns(item.host);
    const savedPattern = failedPatternSelections.get(item.host);
    const chosenPattern =
      savedPattern && candidates.includes(savedPattern) ? savedPattern : candidates[0] || item.host;
    failedPatternSelections.set(item.host, chosenPattern);

    const row = document.createElement('div');
    row.className = 'failed-item' + (matchedRule ? ' is-matched' : '');

    const top = document.createElement('div');
    top.className = 'failed-item-top';

    const hostEl = document.createElement('span');
    hostEl.className = 'failed-host mono';
    hostEl.textContent = item.host;
    hostEl.title = item.sampleUrl ? `${item.sampleUrl}\n${item.lastError}` : item.lastError;

    const countEl = document.createElement('span');
    countEl.className = 'failed-count';
    countEl.textContent = `${item.count}次`;

    top.append(hostEl, countEl);
    row.appendChild(top);

    const typeLabels = (item.resourceTypes || [])
      .slice(0, 3)
      .map(formatResourceTypeLabel)
      .join('/');
    const meta = document.createElement('div');
    meta.className = 'failed-item-meta';

    const errText = document.createElement('span');
    errText.className = 'failed-error-text';
    errText.textContent = typeLabels ? `${item.errorLabel} · ${typeLabels}` : item.errorLabel;
    errText.title = item.lastError || item.errorLabel;
    meta.appendChild(errText);

    if (matchedRule) {
      const matchedPill = document.createElement('span');
      matchedPill.className = 'pill pill-fixed failed-matched-pill';
      matchedPill.textContent = `已匹配 ${matchedRule.pattern}`;
      matchedPill.title = `当前已命中代理规则：${matchedRule.pattern}`;
      meta.appendChild(matchedPill);
      row.appendChild(meta);
    } else {
      row.appendChild(meta);

      const actions = document.createElement('div');
      actions.className = 'failed-item-actions';

      const select = document.createElement('select');
      select.className = 'compact-select failed-pattern-select mono';
      select.title = '选择加入代理的匹配模式';
      for (const cand of candidates) {
        const opt = document.createElement('option');
        opt.value = cand;
        opt.textContent = cand;
        select.appendChild(opt);
      }
      select.value = chosenPattern;
      select.addEventListener('change', () => {
        failedPatternSelections.set(item.host, select.value);
      });

      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'btn btn-primary btn-xs';
      addBtn.textContent = '+ 加入代理';
      addBtn.addEventListener('click', () => {
        addFailedDomainPatterns([select.value]);
      });

      actions.append(select, addBtn);
      row.appendChild(actions);
    }

    els.failedDomainsList.appendChild(row);
  }

  els.failedAddAllBtn.classList.toggle('hidden', unmatchedCount < 2);
}

function renderAll() {
  if (!currentConfig) return;
  renderStatus();
  renderModeAndProfiles();
  renderSiteQuickActions();
  renderFailedDomains();
  renderPrivacy();
}

async function persistAndRender(nextConfig) {
  const res = await sendMessage({ type: 'SAVE_CONFIG', config: nextConfig });
  currentConfig = res.config;
  currentProxyPlan = res.proxyPlan;
  currentProxyControl = res.proxyControl;
  currentProxyError = res.lastProxyError || null;
  renderAll();
}

function showQuickProxyHint(text, kind = '') {
  els.quickProxyHint.textContent = text;
  els.quickProxyHint.className = 'quick-proxy-hint' + (kind ? ` ${kind}` : '');
  els.quickProxyHint.classList.toggle('hidden', !text);
}

async function handleQuickAddProxy(e) {
  e.preventDefault();
  const parsed = parseProxyInput(els.quickProxyInput.value);
  if (!parsed.ok) {
    showQuickProxyHint(parsed.error, 'err');
    return;
  }

  const next = structuredClone(currentConfig);
  const newProfile = {
    id: generateId('prof'),
    name: parsed.suggestedName,
    scheme: parsed.scheme,
    host: parsed.host,
    port: parsed.port,
    username: parsed.scheme === 'http' || parsed.scheme === 'https' ? parsed.username : '',
    password: parsed.scheme === 'http' || parsed.scheme === 'https' ? parsed.password : '',
    bypassList: [...DEFAULT_BYPASS_LIST],
  };
  next.proxy.profiles.push(newProfile);
  next.proxy.activeProfileId = newProfile.id;
  els.quickProxyInput.value = '';
  await persistAndRender(next);

  if (parsed.scheme === 'https' && isIpAddress(parsed.host)) {
    showQuickProxyHint(
      '已添加！注意：若该 IP HTTPS 代理使用自签名证书，Chrome 会拒绝连接，需在系统钥匙串信任证书或改用 CA 证书/HTTP/SOCKS5。'
    );
  } else {
    showQuickProxyHint(`已自动识别并添加：${newProfile.name}`, 'ok');
  }
}

async function selectMode(mode) {
  const next = structuredClone(currentConfig);
  next.proxy.mode = mode;
  await persistAndRender(next);
}

async function selectProfile(profileId) {
  const next = structuredClone(currentConfig);
  next.proxy.activeProfileId = profileId;
  await persistAndRender(next);
}

async function addSiteProxyRule() {
  const pattern = els.sitePatternSelect.value;
  if (!pattern) return;

  const next = structuredClone(currentConfig);
  const idx = next.proxy.rules.findIndex(
    (r) => r.pattern.toLowerCase() === pattern.toLowerCase()
  );
  if (idx >= 0) {
    next.proxy.rules[idx].enabled = true;
  } else {
    next.proxy.rules.unshift({
      id: generateId('rule'),
      pattern,
      profileId: '',
      enabled: true,
    });
  }
  await persistAndRender(next);

  const hasValidProxy = (next.proxy.profiles || []).some(isValidProxyProfile);
  if (next.proxy.enabled === false) {
    showSiteFeedback(`已加入 ${pattern}（请先开启顶部代理开关）`);
  } else if (!hasValidProxy) {
    showSiteFeedback(`已加入 ${pattern}（请先配置代理服务器以生效）`);
  } else if (next.proxy.mode === 'all') {
    showSiteFeedback(`已将 ${pattern} 写入自动路由规则`);
  } else {
    showSiteFeedback(`已生效：${pattern} 将走代理`);
  }
}

async function addFailedDomainPatterns(patterns) {
  const unique = [];
  const seen = new Set();
  for (const raw of patterns || []) {
    const p = String(raw || '').trim();
    if (!p) continue;
    const key = p.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(p);
  }
  if (unique.length === 0) return;

  const next = structuredClone(currentConfig);
  let added = 0;
  for (const pattern of unique) {
    const idx = next.proxy.rules.findIndex(
      (r) => r.pattern.toLowerCase() === pattern.toLowerCase()
    );
    if (idx >= 0) {
      if (next.proxy.rules[idx].enabled === false) {
        next.proxy.rules[idx].enabled = true;
        added += 1;
      }
    } else {
      next.proxy.rules.unshift({
        id: generateId('rule'),
        pattern,
        profileId: '',
        enabled: true,
      });
      added += 1;
    }
  }

  await persistAndRender(next);

  const hasValidProxy = (next.proxy.profiles || []).some(isValidProxyProfile);
  const label = unique.length === 1 ? unique[0] : `${added || unique.length} 条规则`;
  if (next.proxy.enabled === false) {
    showFailedFeedback(`已加入 ${label}（顶部代理开关当前关闭，开启后生效）`);
  } else if (!hasValidProxy) {
    showFailedFeedback(`已加入 ${label}（请先配置代理服务器以生效）`);
  } else {
    showFailedFeedback(`已加入 ${label}，可点击「刷新」重新加载页面`);
  }
}

async function addAllFailedDomains() {
  const rules = currentConfig?.proxy?.rules || [];
  const patterns = [];
  for (const item of currentFailedDomains || []) {
    if (findMatchingEnabledRule(rules, item.host, item.sampleUrl)) continue;
    const chosen =
      failedPatternSelections.get(item.host) || suggestRulePatterns(item.host)[0] || item.host;
    patterns.push(chosen);
  }
  await addFailedDomainPatterns(patterns);
}

async function clearFailedDomains() {
  if (currentTabId === null) return;
  try {
    const res = await sendMessage({ type: 'CLEAR_FAILED_DOMAINS', tabId: currentTabId });
    currentFailedDomains = res.failedDomains || [];
    failedPatternSelections.clear();
    renderFailedDomains();
  } catch (err) {
    showFailedFeedback(err.message || '清空失败');
  }
}

async function reloadActiveTab() {
  if (currentTabId === null) return;
  try {
    await chrome.tabs.reload(currentTabId);
    currentFailedDomains = [];
    failedPatternSelections.clear();
    renderFailedDomains();
    showFailedFeedback('正在刷新当前页面...');
  } catch (err) {
    showFailedFeedback(err.message || '刷新失败');
  }
}

async function removeSiteRule() {
  const pattern = els.sitePatternSelect.value;
  if (!pattern) return;
  const next = structuredClone(currentConfig);
  next.proxy.rules = next.proxy.rules.filter(
    (r) => r.pattern.toLowerCase() !== pattern.toLowerCase()
  );
  await persistAndRender(next);
  showSiteFeedback(`已移出 ${pattern}，恢复默认直连`);
}

async function updatePrivacyField(patch) {
  const next = structuredClone(currentConfig);
  Object.assign(next.privacy, patch);
  await persistAndRender(next);
}

function bindEvents() {
  els.toggleProxyEnabled.addEventListener('change', async (e) => {
    if (!currentConfig) return;
    const prevEnabled = currentConfig.proxy.enabled !== false;
    const next = structuredClone(currentConfig);
    next.proxy.enabled = e.target.checked;
    try {
      await persistAndRender(next);
    } catch (err) {
      els.toggleProxyEnabled.checked = prevEnabled;
      els.controlAlert.textContent = `切换代理开关失败：${err?.message || '未知错误'}`;
      els.controlAlert.classList.remove('hidden');
    }
  });

  for (const tab of els.modeTabs) {
    tab.addEventListener('click', () => selectMode(tab.dataset.mode));
  }

  els.toggleForceLoopback.addEventListener('change', (e) => {
    const next = structuredClone(currentConfig);
    next.proxy.forceIncludeLoopback = e.target.checked;
    persistAndRender(next);
  });

  els.sitePatternSelect.addEventListener('change', () => {
    renderSiteQuickActions();
  });

  els.siteAddProxyBtn.addEventListener('click', () => addSiteProxyRule());
  els.siteRemoveRuleBtn.addEventListener('click', () => removeSiteRule());

  els.failedAddAllBtn.addEventListener('click', () => addAllFailedDomains());
  els.failedReloadBtn.addEventListener('click', () => reloadActiveTab());
  els.failedClearBtn.addEventListener('click', () => clearFailedDomains());

  els.quickProxyForm.addEventListener('submit', handleQuickAddProxy);

  els.openOptionsBtn.addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
  });

  els.webrtcPolicySelect.addEventListener('change', (e) => {
    updatePrivacyField({ webRTCIPHandlingPolicy: e.target.value });
  });

  els.toggleWebrtcPage.addEventListener('change', (e) => {
    updatePrivacyField({ blockWebRTCPageApi: e.target.checked });
  });

  els.toggleNetPred.addEventListener('change', (e) => {
    updatePrivacyField({ disableNetworkPrediction: e.target.checked });
  });

  els.togglePing.addEventListener('change', (e) => {
    updatePrivacyField({ disableHyperlinkAuditing: e.target.checked });
  });

  els.toggleReferer.addEventListener('change', (e) => {
    updatePrivacyField({ refererPolicy: e.target.checked ? 'third_party' : 'default' });
  });

  els.toggleThirdPartyCookie.addEventListener('change', (e) => {
    updatePrivacyField({ blockThirdPartyCookies: e.target.checked });
  });

  if (chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'session' || !changes[FAILED_DOMAINS_SESSION_KEY]) return;
      if (currentTabId === null || !currentConfig) return;
      sendMessage({ type: 'GET_FAILED_DOMAINS', tabId: currentTabId })
        .then((res) => {
          currentFailedDomains = Array.isArray(res.failedDomains) ? res.failedDomains : [];
          renderFailedDomains();
        })
        .catch(() => {});
    });
  }
}

async function init() {
  bindEvents();
  await detectActiveTabHost();
  try {
    const res = await sendMessage({ type: 'GET_STATUS', tabId: currentTabId });
    currentConfig = res.config;
    currentProxyPlan = res.proxyPlan;
    currentProxyControl = res.proxyControl;
    currentProxyError = res.lastProxyError || null;
    currentFailedDomains = Array.isArray(res.failedDomains) ? res.failedDomains : [];
    renderAll();
  } catch (err) {
    els.statusSubtitle.textContent = err.message || '初始化失败';
  }
}

init();
