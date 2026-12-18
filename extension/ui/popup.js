import {
  DEFAULT_BYPASS_LIST,
  generateId,
  isIpAddress,
  isValidProxyProfile,
  parseProxyInput,
} from '../lib/config.js';
import { suggestRulePatterns } from '../lib/pac-generator.js';
import { isPrivacyEffective } from '../lib/privacy-manager.js';

let currentConfig = null;
let currentProxyPlan = null;
let currentProxyControl = null;
let currentProxyError = null;
let currentTabHost = '';
let siteCandidates = [];
let siteFeedbackTimer = null;

const els = {
  statusPill: document.getElementById('statusPill'),
  statusSubtitle: document.getElementById('statusSubtitle'),
  controlAlert: document.getElementById('controlAlert'),
  proxyErrorAlert: document.getElementById('proxyErrorAlert'),
  fallbackAlert: document.getElementById('fallbackAlert'),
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

async function detectActiveTabHost() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const urlStr = tabs?.[0]?.url || '';
    if (!urlStr || !/^https?:\/\//i.test(urlStr)) {
      currentTabHost = '';
      siteCandidates = [];
      return;
    }
    const parsed = new URL(urlStr);
    currentTabHost = parsed.hostname.toLowerCase();
    siteCandidates = suggestRulePatterns(currentTabHost);
  } catch {
    currentTabHost = '';
    siteCandidates = [];
  }
}

function renderStatus() {
  const plan = currentProxyPlan;
  const control = currentProxyControl;

  if (
    control?.levelOfControl === 'controlled_by_other_extensions' ||
    control?.levelOfControl === 'not_controllable'
  ) {
    els.controlAlert.textContent =
      control.levelOfControl === 'not_controllable'
        ? '浏览器代理设置受系统策略限制，扩展无法修改。'
        : '其他浏览器扩展正在控制代理设置，请禁用冲突扩展。';
    els.controlAlert.classList.remove('hidden');
  } else {
    els.controlAlert.classList.add('hidden');
  }

  if (currentProxyError) {
    els.proxyErrorAlert.textContent = `代理连接错误（${currentProxyError.code}）：${currentProxyError.hint}`;
    els.proxyErrorAlert.classList.remove('hidden');
  } else {
    els.proxyErrorAlert.classList.add('hidden');
  }

  if (plan?.fallback) {
    els.fallbackAlert.textContent =
      plan.reason === 'no_valid_proxy_in_auto'
        ? '已配置代理规则，但尚未添加有效代理服务器，当前自动使用原来网络。'
        : '尚未配置有效代理服务器，已自动使用原来网络。';
    els.fallbackAlert.classList.remove('hidden');
  } else {
    els.fallbackAlert.classList.add('hidden');
  }

  els.statusPill.className = 'pill';
  if (plan?.effectiveMode === 'all' && plan.activeProfile) {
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

function renderAll() {
  if (!currentConfig) return;
  renderStatus();
  renderModeAndProfiles();
  renderSiteQuickActions();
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
  if (!hasValidProxy) {
    showSiteFeedback(`已加入 ${pattern}（请先配置代理服务器以生效）`);
  } else if (next.proxy.mode === 'all') {
    showSiteFeedback(`已将 ${pattern} 写入自动路由规则`);
  } else {
    showSiteFeedback(`已生效：${pattern} 将走代理`);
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
}

async function init() {
  bindEvents();
  await detectActiveTabHost();
  try {
    const res = await sendMessage({ type: 'GET_STATUS' });
    currentConfig = res.config;
    currentProxyPlan = res.proxyPlan;
    currentProxyControl = res.proxyControl;
    currentProxyError = res.lastProxyError || null;
    renderAll();
  } catch (err) {
    els.statusSubtitle.textContent = err.message || '初始化失败';
  }
}

init();
