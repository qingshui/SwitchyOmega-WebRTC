import {
  DEFAULT_BYPASS_LIST,
  generateId,
  isIpAddress,
  isValidHost,
  isValidProxyProfile,
  normalizeBypassList,
  normalizeConfig,
  normalizeHost,
  parsePort,
  parseProxyInput,
} from '../lib/config.js';
import { parseBatchRulePatterns, testUrlRouting } from '../lib/pac-generator.js';

let currentConfig = null;
let currentProxyPlan = null;
let currentProxyControl = null;
let currentPrivacyStatus = null;
let currentProxyError = null;
let toastTimer = null;

const els = {
  toast: document.getElementById('toast'),
  navItems: Array.from(document.querySelectorAll('.nav-item')),
  tabPanels: Array.from(document.querySelectorAll('.tab-panel')),
  sidebarStatusPill: document.getElementById('sidebarStatusPill'),
  sidebarStatusDetail: document.getElementById('sidebarStatusDetail'),

  // Proxies tab
  optProxyEnabled: document.getElementById('optProxyEnabled'),
  proxyControlBanner: document.getElementById('proxyControlBanner'),
  proxyDisabledBanner: document.getElementById('proxyDisabledBanner'),
  globalModeSelect: document.getElementById('globalModeSelect'),
  forceOptionsCard: document.getElementById('forceOptionsCard'),
  optForceLoopback: document.getElementById('optForceLoopback'),
  proxyErrorBanner: document.getElementById('proxyErrorBanner'),
  proxyFallbackBanner: document.getElementById('proxyFallbackBanner'),
  profilesTableWrap: document.getElementById('profilesTableWrap'),
  newProfileBtn: document.getElementById('newProfileBtn'),
  profileFormTitle: document.getElementById('profileFormTitle'),
  cancelEditBtn: document.getElementById('cancelEditBtn'),
  profileForm: document.getElementById('profileForm'),
  pfId: document.getElementById('pfId'),
  pfUri: document.getElementById('pfUri'),
  pfParseStatus: document.getElementById('pfParseStatus'),
  pfHttpsIpHint: document.getElementById('pfHttpsIpHint'),
  pfDetails: document.getElementById('pfDetails'),
  pfName: document.getElementById('pfName'),
  pfScheme: document.getElementById('pfScheme'),
  pfHost: document.getElementById('pfHost'),
  pfPort: document.getElementById('pfPort'),
  pfUser: document.getElementById('pfUser'),
  pfPass: document.getElementById('pfPass'),
  authRow: document.getElementById('authRow'),
  socksAuthHint: document.getElementById('socksAuthHint'),
  pfBypass: document.getElementById('pfBypass'),
  saveAndEnableBtn: document.getElementById('saveAndEnableBtn'),

  // Rules tab
  batchPreviewTag: document.getElementById('batchPreviewTag'),
  ruleForm: document.getElementById('ruleForm'),
  rulePattern: document.getElementById('rulePattern'),
  ruleProfileId: document.getElementById('ruleProfileId'),
  ruleCountTag: document.getElementById('ruleCountTag'),
  clearAllRulesBtn: document.getElementById('clearAllRulesBtn'),
  rulesTableWrap: document.getElementById('rulesTableWrap'),
  testUrlInput: document.getElementById('testUrlInput'),
  testUrlBtn: document.getElementById('testUrlBtn'),
  testUrlResult: document.getElementById('testUrlResult'),

  // Privacy tab
  presetStandardBtn: document.getElementById('presetStandardBtn'),
  presetStrictBtn: document.getElementById('presetStrictBtn'),
  privacyScopeSelect: document.getElementById('privacyScopeSelect'),
  optWebrtcPolicy: document.getElementById('optWebrtcPolicy'),
  optWebrtcPageApi: document.getElementById('optWebrtcPageApi'),
  optNetPrediction: document.getElementById('optNetPrediction'),
  optHyperlinkAudit: document.getElementById('optHyperlinkAudit'),
  optDnt: document.getElementById('optDnt'),
  optRefererPolicy: document.getElementById('optRefererPolicy'),
  optThirdPartyCookies: document.getElementById('optThirdPartyCookies'),
  refreshInspectBtn: document.getElementById('refreshInspectBtn'),
  privacyInspectWrap: document.getElementById('privacyInspectWrap'),

  // Backup tab
  exportMaskPasswords: document.getElementById('exportMaskPasswords'),
  exportBtn: document.getElementById('exportBtn'),
  importFileInput: document.getElementById('importFileInput'),
  importBtn: document.getElementById('importBtn'),
  resetBtn: document.getElementById('resetBtn'),
};

function showToast(msg) {
  els.toast.textContent = msg;
  els.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.classList.add('hidden');
  }, 2400);
}

function sendMessage(payload) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(payload, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (!response?.ok) {
        reject(new Error(response?.error || '请求失败'));
        return;
      }
      resolve(response);
    });
  });
}

async function saveAndRefresh(nextConfig, toastMessage = '已保存并生效') {
  const res = await sendMessage({ type: 'SAVE_CONFIG', config: nextConfig });
  currentConfig = res.config;
  currentProxyPlan = res.proxyPlan;
  currentProxyControl = res.proxyControl || null;
  currentPrivacyStatus = res.privacyStatus;
  currentProxyError = res.lastProxyError || null;
  renderAll();
  if (toastMessage) showToast(toastMessage);
}

function switchTab(tabName) {
  for (const item of els.navItems) {
    item.classList.toggle('active', item.dataset.tab === tabName);
  }
  for (const panel of els.tabPanels) {
    panel.classList.toggle('hidden', panel.id !== `tab-${tabName}`);
  }
}

function renderSidebarStatus() {
  const plan = currentProxyPlan;
  els.sidebarStatusPill.className = 'pill';
  if (plan?.disabled) {
    els.sidebarStatusPill.classList.add('pill-system');
    els.sidebarStatusPill.textContent = '代理已关闭';
    els.sidebarStatusDetail.textContent = '总开关已关闭，已强制直连';
  } else if (plan?.effectiveMode === 'all' && plan.activeProfile) {
    els.sidebarStatusPill.classList.add('pill-force');
    els.sidebarStatusPill.textContent = '全部代理生效中';
    const p = plan.activeProfile;
    els.sidebarStatusDetail.textContent = `${p.name} (${p.scheme}://${p.host}:${p.port})`;
  } else if (plan?.effectiveMode === 'auto') {
    els.sidebarStatusPill.classList.add('pill-auto');
    els.sidebarStatusPill.textContent = '自动路由生效中';
    els.sidebarStatusDetail.textContent = `${plan.activeRuleCount || 0} 条规则生效中`;
  } else if (plan?.fallback) {
    els.sidebarStatusPill.classList.add('pill-warn');
    els.sidebarStatusPill.textContent = '已回退原来网络';
    els.sidebarStatusDetail.textContent = '尚未配置有效代理服务器';
  } else {
    els.sidebarStatusPill.classList.add('pill-system');
    els.sidebarStatusPill.textContent = '原来网络';
    els.sidebarStatusDetail.textContent = '未配置规则，遵循原来网络';
  }
}

function updateSchemeAuthVisibility() {
  const isSocks = els.pfScheme.value === 'socks4' || els.pfScheme.value === 'socks5';
  els.authRow.classList.toggle('hidden', isSocks);
  els.socksAuthHint.classList.toggle('hidden', !isSocks);
  const showHttpsIp = els.pfScheme.value === 'https' && isIpAddress(els.pfHost.value);
  els.pfHttpsIpHint.classList.toggle('hidden', !showHttpsIp);
}

function buildProxyUri(profile) {
  const hostDisp = profile.host.includes(':') ? `[${profile.host}]` : profile.host;
  const auth = profile.username
    ? `${encodeURIComponent(profile.username)}:${encodeURIComponent(profile.password || '')}@`
    : '';
  return `${profile.scheme}://${auth}${hostDisp}:${profile.port}`;
}

function applyParsedProxyToForm(rawValue) {
  const trimmed = String(rawValue || '').trim();
  if (!trimmed) {
    els.pfParseStatus.textContent =
      '支持格式：scheme://user:pass@host:port、host:port、host:port:user:pass。';
    els.pfParseStatus.className = 'help-text';
    return null;
  }
  const parsed = parseProxyInput(trimmed);
  if (!parsed.ok) {
    els.pfParseStatus.textContent = parsed.error;
    els.pfParseStatus.className = 'help-text err';
    return null;
  }
  els.pfScheme.value = parsed.scheme;
  els.pfHost.value = parsed.host;
  els.pfPort.value = parsed.port;
  els.pfUser.value = parsed.username;
  els.pfPass.value = parsed.password;
  if (!els.pfName.value.trim()) {
    els.pfName.value = parsed.suggestedName;
  }
  const authLabel = parsed.username ? ' · 含账号认证' : '';
  els.pfParseStatus.textContent = `已自动识别：${parsed.scheme.toUpperCase()} · ${parsed.host}:${parsed.port}${authLabel}`;
  els.pfParseStatus.className = 'help-text ok';
  updateSchemeAuthVisibility();
  return parsed;
}

function resetProfileForm() {
  els.pfId.value = '';
  els.pfUri.value = '';
  els.pfName.value = '';
  els.pfScheme.value = 'http';
  els.pfHost.value = '';
  els.pfPort.value = '';
  els.pfUser.value = '';
  els.pfPass.value = '';
  els.pfBypass.value = DEFAULT_BYPASS_LIST.join('\n');
  els.pfParseStatus.textContent =
    '支持格式：scheme://user:pass@host:port、host:port、host:port:user:pass。';
  els.pfParseStatus.className = 'help-text';
  els.pfDetails.open = false;
  els.profileFormTitle.textContent = '添加代理服务器';
  els.cancelEditBtn.classList.add('hidden');
  updateSchemeAuthVisibility();
}

function loadProfileIntoForm(profile) {
  els.pfId.value = profile.id;
  els.pfUri.value = isValidProxyProfile(profile) ? buildProxyUri(profile) : '';
  els.pfName.value = profile.name;
  els.pfScheme.value = profile.scheme;
  els.pfHost.value = profile.host;
  els.pfPort.value = profile.port || '';
  els.pfUser.value = profile.username || '';
  els.pfPass.value = profile.password || '';
  els.pfBypass.value = (profile.bypassList || []).join('\n');
  els.pfParseStatus.textContent = '可直接替换上方链接，或在下方修改详细字段。';
  els.pfParseStatus.className = 'help-text';
  els.pfDetails.open = true;
  els.profileFormTitle.textContent = `编辑代理：${profile.name}`;
  els.cancelEditBtn.classList.remove('hidden');
  updateSchemeAuthVisibility();
}

function renderProxiesTab() {
  const proxy = currentConfig.proxy;
  const proxyEnabled = proxy.enabled !== false;
  const control = currentProxyControl;
  els.optProxyEnabled.checked = proxyEnabled;
  els.proxyDisabledBanner.classList.toggle('hidden', proxyEnabled);

  if (
    control?.levelOfControl === 'controlled_by_other_extensions' ||
    control?.levelOfControl === 'not_controllable'
  ) {
    els.proxyControlBanner.textContent =
      control.levelOfControl === 'not_controllable'
        ? '浏览器代理设置受系统策略限制，扩展无法修改。'
        : '其他浏览器扩展正在控制代理设置，请禁用冲突扩展。';
    els.proxyControlBanner.classList.remove('hidden');
  } else if (!proxyEnabled && control?.value?.mode && control.value.mode !== 'direct') {
    els.proxyControlBanner.textContent = `代理关闭未完全生效（当前浏览器代理模式仍为 ${control.value.mode}），请检查冲突扩展或重载扩展后重试。`;
    els.proxyControlBanner.classList.remove('hidden');
  } else {
    els.proxyControlBanner.classList.add('hidden');
  }
  els.globalModeSelect.value = proxy.mode;
  els.forceOptionsCard.classList.toggle('hidden', proxy.mode !== 'all');
  els.optForceLoopback.checked = Boolean(proxy.forceIncludeLoopback);

  if (currentProxyError && proxyEnabled) {
    els.proxyErrorBanner.textContent = `最近代理连接错误（${currentProxyError.code}）：${currentProxyError.hint}`;
    els.proxyErrorBanner.classList.remove('hidden');
  } else {
    els.proxyErrorBanner.classList.add('hidden');
  }

  if (currentProxyPlan?.fallback && proxyEnabled) {
    els.proxyFallbackBanner.textContent =
      currentProxyPlan.reason === 'no_valid_proxy_in_auto'
        ? '已配置自动路由代理规则，但尚未添加有效代理服务器，当前自动走原来网络。'
        : '当前选择了「全部代理」，但尚未配置有效代理服务器，当前自动走原来网络。';
    els.proxyFallbackBanner.classList.remove('hidden');
  } else {
    els.proxyFallbackBanner.classList.add('hidden');
  }

  const profiles = proxy.profiles || [];
  if (profiles.length === 0) {
    els.profilesTableWrap.innerHTML =
      '<div class="empty-state">尚未添加任何代理服务器。<br/>不配置代理时，自动走原来网络，同时仍可提供隐私防泄漏保护。</div>';
    return;
  }

  const table = document.createElement('table');
  table.className = 'data-table';
  table.innerHTML = `
    <thead>
      <tr>
        <th>名称</th>
        <th>地址</th>
        <th>状态</th>
        <th style="text-align:right">操作</th>
      </tr>
    </thead>
    <tbody></tbody>
  `;
  const tbody = table.querySelector('tbody');

  for (const profile of profiles) {
    const valid = isValidProxyProfile(profile);
    const isActive = profile.id === proxy.activeProfileId;
    const tr = document.createElement('tr');

    const tdName = document.createElement('td');
    tdName.textContent = profile.name;
    if (profile.username) {
      const authTag = document.createElement('span');
      authTag.className = 'pill pill-system';
      authTag.style.marginLeft = '6px';
      authTag.textContent = '认证';
      tdName.appendChild(authTag);
    }

    const tdEndpoint = document.createElement('td');
    tdEndpoint.className = 'mono';
    tdEndpoint.textContent = valid ? `${profile.scheme}://${profile.host}:${profile.port}` : '配置不完整';

    const tdStatus = document.createElement('td');
    const pill = document.createElement('span');
    pill.className = 'pill ' + (!valid ? 'pill-warn' : isActive ? 'pill-fixed' : 'pill-system');
    pill.textContent = !valid ? '无效' : isActive ? '当前代理' : '备用';
    tdStatus.appendChild(pill);

    const tdActions = document.createElement('td');
    const actionsDiv = document.createElement('div');
    actionsDiv.className = 'table-actions';

    const useBtn = document.createElement('button');
    useBtn.type = 'button';
    useBtn.className = 'btn btn-sm' + (isActive && proxy.mode === 'all' ? ' btn-primary' : '');
    useBtn.textContent = isActive && proxy.mode === 'all' ? '全部代理中' : '全部代理';
    useBtn.disabled = !valid;
    useBtn.addEventListener('click', () => {
      const next = structuredClone(currentConfig);
      next.proxy.enabled = true;
      next.proxy.activeProfileId = profile.id;
      next.proxy.mode = 'all';
      saveAndRefresh(next, `已开启全部代理：${profile.name}`);
    });

    const selectBtn = document.createElement('button');
    selectBtn.type = 'button';
    selectBtn.className = 'btn btn-sm';
    selectBtn.textContent = isActive ? '默认代理' : '设为默认';
    selectBtn.disabled = !valid || isActive;
    selectBtn.addEventListener('click', () => {
      const next = structuredClone(currentConfig);
      next.proxy.activeProfileId = profile.id;
      saveAndRefresh(next, `已设为默认代理：${profile.name}`);
    });

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'btn btn-sm';
    editBtn.textContent = '编辑';
    editBtn.addEventListener('click', () => loadProfileIntoForm(profile));

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn-sm btn-danger';
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', () => {
      const next = structuredClone(currentConfig);
      next.proxy.profiles = next.proxy.profiles.filter((p) => p.id !== profile.id);
      if (next.proxy.activeProfileId === profile.id) {
        next.proxy.activeProfileId = next.proxy.profiles[0]?.id || null;
      }
      if (els.pfId.value === profile.id) {
        resetProfileForm();
      }
      saveAndRefresh(next, `已删除代理：${profile.name}`);
    });

    actionsDiv.append(useBtn, selectBtn, editBtn, delBtn);
    tdActions.appendChild(actionsDiv);
    tr.append(tdName, tdEndpoint, tdStatus, tdActions);
    tbody.appendChild(tr);
  }

  els.profilesTableWrap.innerHTML = '';
  els.profilesTableWrap.appendChild(table);
}

function renderRulesTab() {
  const proxy = currentConfig.proxy;

  // Populate profile selector for new rules
  const currentSel = els.ruleProfileId.value;
  els.ruleProfileId.innerHTML = '<option value="">使用当前代理</option>';
  for (const p of proxy.profiles || []) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = `${p.name} (${p.scheme}://${p.host}:${p.port})`;
    els.ruleProfileId.appendChild(opt);
  }
  els.ruleProfileId.value = currentSel;

  const rules = proxy.rules || [];
  els.ruleCountTag.textContent = `${rules.length} 条`;
  els.clearAllRulesBtn.classList.toggle('hidden', rules.length === 0);

  if (rules.length === 0) {
    els.rulesTableWrap.innerHTML =
      '<div class="empty-state">暂无路由规则。未配置规则时全部走原来网络（直连），添加规则后仅命中规则的网站走代理。</div>';
    return;
  }

  const profileMap = new Map((proxy.profiles || []).map((p) => [p.id, p]));
  const table = document.createElement('table');
  table.className = 'data-table';
  table.innerHTML = `
    <thead>
      <tr>
        <th style="width:52px">启用</th>
        <th>匹配模式</th>
        <th>使用代理</th>
        <th style="text-align:right">排序 / 操作</th>
      </tr>
    </thead>
    <tbody></tbody>
  `;
  const tbody = table.querySelector('tbody');

  rules.forEach((rule, index) => {
    const tr = document.createElement('tr');

    const tdEnable = document.createElement('td');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = rule.enabled !== false;
    cb.addEventListener('change', () => {
      const next = structuredClone(currentConfig);
      next.proxy.rules[index].enabled = cb.checked;
      saveAndRefresh(next, cb.checked ? '已启用规则' : '已停用规则');
    });
    tdEnable.appendChild(cb);

    const tdPattern = document.createElement('td');
    tdPattern.className = 'mono';
    tdPattern.textContent = rule.pattern;

    const tdAction = document.createElement('td');
    const badge = document.createElement('span');
    const target = rule.profileId ? profileMap.get(rule.profileId) : null;
    badge.className = 'pill pill-fixed';
    badge.textContent = target ? `代理: ${target.name}` : '代理: 当前代理';
    tdAction.appendChild(badge);

    const tdOps = document.createElement('td');
    const ops = document.createElement('div');
    ops.className = 'table-actions';

    const upBtn = document.createElement('button');
    upBtn.type = 'button';
    upBtn.className = 'btn btn-sm';
    upBtn.textContent = '上移';
    upBtn.disabled = index === 0;
    upBtn.addEventListener('click', () => {
      const next = structuredClone(currentConfig);
      [next.proxy.rules[index - 1], next.proxy.rules[index]] = [
        next.proxy.rules[index],
        next.proxy.rules[index - 1],
      ];
      saveAndRefresh(next, '已调整规则顺序');
    });

    const downBtn = document.createElement('button');
    downBtn.type = 'button';
    downBtn.className = 'btn btn-sm';
    downBtn.textContent = '下移';
    downBtn.disabled = index === rules.length - 1;
    downBtn.addEventListener('click', () => {
      const next = structuredClone(currentConfig);
      [next.proxy.rules[index + 1], next.proxy.rules[index]] = [
        next.proxy.rules[index],
        next.proxy.rules[index + 1],
      ];
      saveAndRefresh(next, '已调整规则顺序');
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn-sm btn-danger';
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', () => {
      const next = structuredClone(currentConfig);
      next.proxy.rules.splice(index, 1);
      saveAndRefresh(next, '已删除规则');
    });

    ops.append(upBtn, downBtn, delBtn);
    tdOps.appendChild(ops);
    tr.append(tdEnable, tdPattern, tdAction, tdOps);
    tbody.appendChild(tr);
  });

  els.rulesTableWrap.innerHTML = '';
  els.rulesTableWrap.appendChild(table);
}

function formatControlLabel(level) {
  switch (level) {
    case 'controlled_by_this_extension':
      return '由本扩展控制';
    case 'controllable_by_this_extension':
      return '浏览器默认（可控制）';
    case 'controlled_by_other_extensions':
      return '被其他扩展占用';
    case 'not_controllable':
      return '被系统策略锁定';
    default:
      return level || '未知';
  }
}

function renderPrivacyTab() {
  const p = currentConfig.privacy;
  els.privacyScopeSelect.value = p.scope;
  els.optWebrtcPolicy.value = p.webRTCIPHandlingPolicy;
  els.optWebrtcPageApi.checked = Boolean(p.blockWebRTCPageApi);
  els.optNetPrediction.checked = Boolean(p.disableNetworkPrediction);
  els.optHyperlinkAudit.checked = Boolean(p.disableHyperlinkAuditing);
  els.optDnt.checked = Boolean(p.enableDoNotTrack);
  els.optRefererPolicy.value = p.refererPolicy;
  els.optThirdPartyCookies.checked = Boolean(p.blockThirdPartyCookies);

  renderPrivacyInspection();
}

function renderPrivacyInspection() {
  const s = currentPrivacyStatus;
  if (!s) {
    els.privacyInspectWrap.innerHTML = '<div class="empty-state">正在读取浏览器隐私状态...</div>';
    return;
  }

  const items = [
    {
      name: 'WebRTC IP 策略',
      val: s.webRTCIPHandlingPolicy?.supported
        ? String(s.webRTCIPHandlingPolicy.value)
        : '浏览器不支持',
      ctrl: formatControlLabel(s.webRTCIPHandlingPolicy?.levelOfControl),
    },
    {
      name: '页面级 WebRTC 禁用脚本',
      val: s.webRTCPageScriptActive ? '已注册（MAIN world）' : '未启用',
      ctrl: s.webRTCPageScriptActive ? '所有页面及 iframe 生效' : '零页面注入开销',
    },
    {
      name: 'DNS / 网络预解析',
      val: s.networkPredictionEnabled?.supported
        ? s.networkPredictionEnabled.value === false
          ? '已禁用（防泄漏）'
          : '允许（浏览器默认）'
        : '浏览器不支持',
      ctrl: formatControlLabel(s.networkPredictionEnabled?.levelOfControl),
    },
    {
      name: '超链接 Ping 追踪',
      val: s.hyperlinkAuditingEnabled?.supported
        ? s.hyperlinkAuditingEnabled.value === false
          ? '已禁用（防追踪）'
          : '允许（浏览器默认）'
        : '浏览器不支持',
      ctrl: formatControlLabel(s.hyperlinkAuditingEnabled?.levelOfControl),
    },
    {
      name: 'Referer 防护',
      val:
        s.referrersEnabled?.value === false
          ? '已全局禁用'
          : s.refererThirdPartyStripActive
            ? '已开启跨站精简（DNR）'
            : '浏览器默认',
      ctrl: s.refererThirdPartyStripActive
        ? '第三方请求移除 Referer'
        : formatControlLabel(s.referrersEnabled?.levelOfControl),
    },
    {
      name: '第三方 Cookie',
      val: s.thirdPartyCookiesAllowed?.supported
        ? s.thirdPartyCookiesAllowed.value === false
          ? '已拦截'
          : '允许（浏览器默认）'
        : '浏览器不支持',
      ctrl: formatControlLabel(s.thirdPartyCookiesAllowed?.levelOfControl),
    },
  ];

  els.privacyInspectWrap.innerHTML = '';
  for (const item of items) {
    const div = document.createElement('div');
    div.className = 'inspect-item';
    div.innerHTML = `
      <div class="inspect-name"></div>
      <div class="inspect-val mono"></div>
      <div class="inspect-ctrl"></div>
    `;
    div.querySelector('.inspect-name').textContent = item.name;
    div.querySelector('.inspect-val').textContent = item.val;
    div.querySelector('.inspect-ctrl').textContent = item.ctrl;
    els.privacyInspectWrap.appendChild(div);
  }
}

function renderAll() {
  if (!currentConfig) return;
  renderSidebarStatus();
  renderProxiesTab();
  renderRulesTab();
  renderPrivacyTab();
}

function readProfileFormData() {
  // If user pasted into quick URI box and host/port aren't filled yet, parse it first
  if (els.pfUri.value.trim() && (!els.pfHost.value.trim() || !els.pfPort.value)) {
    const parsed = applyParsedProxyToForm(els.pfUri.value);
    if (!parsed) {
      showToast(els.pfParseStatus.textContent || '代理链接格式无法识别');
      return null;
    }
  }

  // Also support pasting full URI directly into host field
  if (els.pfHost.value.includes('://') || els.pfHost.value.includes('@')) {
    const parsed = applyParsedProxyToForm(els.pfHost.value);
    if (!parsed) {
      showToast(els.pfParseStatus.textContent || '代理地址格式无法识别');
      return null;
    }
  }

  const scheme = els.pfScheme.value;
  const host = normalizeHost(els.pfHost.value);
  const port = parsePort(els.pfPort.value);

  if (!isValidHost(host)) {
    showToast('请粘贴完整代理链接或填写有效的服务器地址');
    return null;
  }
  if (port === null) {
    showToast('端口必须是 1 到 65535 之间的整数');
    return null;
  }

  const displayHost = host.includes(':') ? `[${host}]` : host;
  const name = els.pfName.value.trim() || `${scheme.toUpperCase()} ${displayHost}:${port}`;
  const isSocks = scheme === 'socks4' || scheme === 'socks5';
  return {
    id: els.pfId.value || generateId('prof'),
    name,
    scheme,
    host,
    port,
    username: isSocks ? '' : els.pfUser.value.trim(),
    password: isSocks ? '' : els.pfPass.value,
    bypassList: normalizeBypassList(els.pfBypass.value),
  };
}

function saveProfileFromForm(enableAfterSave) {
  const profile = readProfileFormData();
  if (!profile) return;

  const next = structuredClone(currentConfig);
  const idx = next.proxy.profiles.findIndex((p) => p.id === profile.id);
  if (idx >= 0) {
    next.proxy.profiles[idx] = profile;
  } else {
    next.proxy.profiles.push(profile);
  }

  if (enableAfterSave || !next.proxy.activeProfileId) {
    next.proxy.activeProfileId = profile.id;
  }
  if (enableAfterSave) {
    next.proxy.enabled = true;
    next.proxy.mode = 'all';
  }

  resetProfileForm();
  saveAndRefresh(
    next,
    enableAfterSave ? `已保存并开启全部代理：${profile.name}` : `已保存代理：${profile.name}`
  );
}

function runRuleTest() {
  const result = testUrlRouting(currentConfig.proxy, els.testUrlInput.value);
  els.testUrlResult.classList.remove('hidden', 'notice-info', 'notice-warn', 'notice-success');
  if (!result.valid) {
    els.testUrlResult.classList.add('notice-warn');
    els.testUrlResult.textContent = result.error;
    return;
  }
  els.testUrlResult.classList.add('notice-success');
  const ruleText = result.matchedRule
    ? `命中规则「${result.matchedRule.pattern}」`
    : '未命中规则（默认直连）';
  const bypassText = result.bypassed ? '（命中代理绕过列表，改为直连）' : '';
  const extra = result.note ? ` · ${result.note}` : '';
  els.testUrlResult.textContent = `${result.host} => ${result.directive} · ${ruleText}${bypassText}${extra}`;
}

function exportConfigFile() {
  const snapshot = structuredClone(currentConfig);
  if (els.exportMaskPasswords.checked) {
    for (const p of snapshot.proxy.profiles) {
      p.password = '';
    }
  }
  const blob = new Blob([JSON.stringify(snapshot, null, 2)], {
    type: 'application/json;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `switchyomega-privacy-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
  showToast('已导出 JSON 配置文件');
}

function bindEvents() {
  for (const item of els.navItems) {
    item.addEventListener('click', () => switchTab(item.dataset.tab));
  }

  els.optProxyEnabled.addEventListener('change', async (e) => {
    if (!currentConfig) return;
    const prevEnabled = currentConfig.proxy.enabled !== false;
    const next = structuredClone(currentConfig);
    next.proxy.enabled = e.target.checked;
    try {
      await saveAndRefresh(next, e.target.checked ? '已开启代理总开关' : '已关闭代理总开关（强制直连）');
    } catch (err) {
      els.optProxyEnabled.checked = prevEnabled;
      showToast(`切换代理开关失败：${err?.message || '未知错误'}`);
    }
  });

  els.globalModeSelect.addEventListener('change', (e) => {
    const next = structuredClone(currentConfig);
    next.proxy.mode = e.target.value;
    saveAndRefresh(next, e.target.value === 'all' ? '已切换为全部代理模式' : '已切换为自动路由模式');
  });

  els.optForceLoopback.addEventListener('change', (e) => {
    const next = structuredClone(currentConfig);
    next.proxy.forceIncludeLoopback = e.target.checked;
    saveAndRefresh(next, '已更新本机回环代理设置');
  });

  els.newProfileBtn.addEventListener('click', resetProfileForm);
  els.cancelEditBtn.addEventListener('click', resetProfileForm);
  els.pfUri.addEventListener('input', () => applyParsedProxyToForm(els.pfUri.value));
  els.pfHost.addEventListener('input', () => {
    if (els.pfHost.value.includes('://') || els.pfHost.value.includes('@')) {
      els.pfUri.value = els.pfHost.value;
      applyParsedProxyToForm(els.pfUri.value);
    } else {
      updateSchemeAuthVisibility();
    }
  });
  els.pfScheme.addEventListener('change', updateSchemeAuthVisibility);

  els.profileForm.addEventListener('submit', (e) => {
    e.preventDefault();
    saveProfileFromForm(false);
  });

  els.saveAndEnableBtn.addEventListener('click', () => {
    saveProfileFromForm(true);
  });

  // Rules tab
  const updateBatchPreview = () => {
    const { valid, invalid } = parseBatchRulePatterns(els.rulePattern.value);
    if (invalid.length > 0) {
      els.batchPreviewTag.className = 'pill pill-warn';
      els.batchPreviewTag.textContent = `有效 ${valid.length} / 无效 ${invalid.length}`;
    } else {
      els.batchPreviewTag.className = 'pill pill-system';
      els.batchPreviewTag.textContent = `待添加 ${valid.length} 条`;
    }
  };
  els.rulePattern.addEventListener('input', updateBatchPreview);

  els.ruleForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const { valid, invalid } = parseBatchRulePatterns(els.rulePattern.value);
    if (valid.length === 0) {
      showToast(invalid.length > 0 ? '未识别到有效规则，请检查格式' : '请输入至少一条规则');
      return;
    }

    const next = structuredClone(currentConfig);
    const existingSet = new Set(next.proxy.rules.map((r) => r.pattern.toLowerCase()));
    let added = 0;
    let skipped = 0;

    for (const pattern of valid) {
      if (existingSet.has(pattern.toLowerCase())) {
        skipped++;
        continue;
      }
      existingSet.add(pattern.toLowerCase());
      next.proxy.rules.push({
        id: generateId('rule'),
        pattern,
        profileId: els.ruleProfileId.value,
        enabled: true,
      });
      added++;
    }

    els.rulePattern.value = '';
    updateBatchPreview();

    if (added === 0) {
      showToast(`全部 ${skipped} 条规则均已存在，未重复添加`);
      return;
    }

    const extra = [];
    if (skipped > 0) extra.push(`跳过 ${skipped} 条重复`);
    if (invalid.length > 0) extra.push(`忽略 ${invalid.length} 条无效`);
    const suffix = extra.length > 0 ? `（${extra.join('，')}）` : '';
    saveAndRefresh(next, `已批量添加 ${added} 条代理规则${suffix}`);
  });

  els.clearAllRulesBtn.addEventListener('click', () => {
    if (!window.confirm('确认清空全部路由规则？清空后自动路由模式将走原来网络。')) {
      return;
    }
    const next = structuredClone(currentConfig);
    next.proxy.rules = [];
    saveAndRefresh(next, '已清空全部路由规则');
  });

  els.testUrlBtn.addEventListener('click', runRuleTest);
  els.testUrlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      runRuleTest();
    }
  });

  // Privacy tab
  const savePrivacyPatch = (patch, msg = '已更新隐私策略') => {
    const next = structuredClone(currentConfig);
    Object.assign(next.privacy, patch);
    saveAndRefresh(next, msg);
  };

  els.privacyScopeSelect.addEventListener('change', (e) =>
    savePrivacyPatch({ scope: e.target.value })
  );
  els.optWebrtcPolicy.addEventListener('change', (e) =>
    savePrivacyPatch({ webRTCIPHandlingPolicy: e.target.value })
  );
  els.optWebrtcPageApi.addEventListener('change', (e) =>
    savePrivacyPatch({ blockWebRTCPageApi: e.target.checked })
  );
  els.optNetPrediction.addEventListener('change', (e) =>
    savePrivacyPatch({ disableNetworkPrediction: e.target.checked })
  );
  els.optHyperlinkAudit.addEventListener('change', (e) =>
    savePrivacyPatch({ disableHyperlinkAuditing: e.target.checked })
  );
  els.optDnt.addEventListener('change', (e) =>
    savePrivacyPatch({ enableDoNotTrack: e.target.checked })
  );
  els.optRefererPolicy.addEventListener('change', (e) =>
    savePrivacyPatch({ refererPolicy: e.target.value })
  );
  els.optThirdPartyCookies.addEventListener('change', (e) =>
    savePrivacyPatch({ blockThirdPartyCookies: e.target.checked })
  );

  els.presetStandardBtn.addEventListener('click', () => {
    savePrivacyPatch(
      {
        scope: 'always',
        webRTCIPHandlingPolicy: 'disable_non_proxied_udp',
        blockWebRTCPageApi: false,
        disableNetworkPrediction: true,
        disableHyperlinkAuditing: true,
        enableDoNotTrack: true,
        refererPolicy: 'default',
        blockThirdPartyCookies: false,
      },
      '已应用标准隐私防护'
    );
  });

  els.presetStrictBtn.addEventListener('click', () => {
    savePrivacyPatch(
      {
        scope: 'always',
        webRTCIPHandlingPolicy: 'disable_non_proxied_udp',
        blockWebRTCPageApi: true,
        disableNetworkPrediction: true,
        disableHyperlinkAuditing: true,
        enableDoNotTrack: true,
        refererPolicy: 'third_party',
        blockThirdPartyCookies: true,
      },
      '已应用最强隐私防护'
    );
  });

  els.refreshInspectBtn.addEventListener('click', async () => {
    const res = await sendMessage({ type: 'INSPECT_PRIVACY' });
    currentPrivacyStatus = res.privacyStatus;
    renderPrivacyInspection();
    showToast('已刷新浏览器实时隐私状态');
  });

  // Backup tab
  els.exportBtn.addEventListener('click', exportConfigFile);
  els.importBtn.addEventListener('click', () => els.importFileInput.click());
  els.importFileInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const normalized = normalizeConfig(parsed);
      await saveAndRefresh(normalized, '配置导入成功并已生效');
    } catch (err) {
      showToast(`导入失败：${err.message || 'JSON 格式错误'}`);
    } finally {
      els.importFileInput.value = '';
    }
  });

  els.resetBtn.addEventListener('click', async () => {
    if (!window.confirm('确认重置全部代理配置与隐私设置？重置后将自动走系统默认网络。')) {
      return;
    }
    const res = await sendMessage({ type: 'RESET_CONFIG' });
    currentConfig = res.config;
    currentProxyPlan = res.proxyPlan;
    currentProxyControl = res.proxyControl || null;
    currentPrivacyStatus = res.privacyStatus;
    resetProfileForm();
    renderAll();
    showToast('已恢复默认设置');
  });
}

async function init() {
  resetProfileForm();
  bindEvents();
  try {
    const res = await sendMessage({ type: 'GET_STATUS' });
    currentConfig = res.config;
    currentProxyPlan = res.proxyPlan;
    currentProxyControl = res.proxyControl || null;
    currentPrivacyStatus = res.privacyStatus;
    currentProxyError = res.lastProxyError || null;
    renderAll();
  } catch (err) {
    showToast(`初始化失败：${err.message}`);
  }
}

init();
