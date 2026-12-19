import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import {
  createDefaultConfig,
  isIpAddress,
  isValidProxyProfile,
  normalizeConfig,
  parseProxyInput,
} from '../extension/lib/config.js';
import {
  applyProxyConfig,
  createProxyAuthController,
  findProxyCredentials,
  resolveProxyPlan,
} from '../extension/lib/proxy-manager.js';
import {
  generatePacScript,
  parseBatchRulePatterns,
  suggestRulePatterns,
  testUrlRouting,
} from '../extension/lib/pac-generator.js';

function createMockProxySettingsApi() {
  const calls = [];
  return {
    calls,
    async clear(opts) {
      calls.push({ op: 'clear', opts });
    },
    async set(opts) {
      calls.push({ op: 'set', opts });
    },
  };
}

function evalPac(script, url, host) {
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  assert.equal(typeof sandbox.FindProxyForURL, 'function');
  return sandbox.FindProxyForURL(url, host);
}

test('default config starts in auto mode with proxy enabled, no rules, and uses original system network', async () => {
  const config = createDefaultConfig();
  assert.equal(config.proxy.enabled, true);
  assert.equal(config.proxy.mode, 'auto');
  assert.deepEqual(config.proxy.profiles, []);
  assert.deepEqual(config.proxy.rules, []);
  assert.equal(config.proxy.activeProfileId, null);

  const api = createMockProxySettingsApi();
  const plan = await applyProxyConfig(config.proxy, api);
  assert.equal(plan.effectiveMode, 'system');
  assert.equal(plan.disabled, false);
  assert.equal(plan.fallback, false);
  assert.equal(plan.reason, 'no_rules_original_network');
  assert.equal(api.calls.length, 1);
  assert.equal(api.calls[0].op, 'clear');
});

test('master proxy switch disabled forces direct mode in both all and auto modes without losing settings', async () => {
  const cfg = normalizeConfig({
    proxy: {
      enabled: false,
      mode: 'all',
      activeProfileId: 'p1',
      profiles: [
        {
          id: 'p1',
          name: 'Local HTTP',
          scheme: 'http',
          host: '127.0.0.1',
          port: 7890,
          username: 'alice',
          password: 'secret',
        },
      ],
      rules: [{ id: 'r1', pattern: '*.example.com', profileId: '', enabled: true }],
    },
  });

  assert.equal(cfg.proxy.enabled, false);
  assert.equal(cfg.proxy.mode, 'all');

  const apiAll = createMockProxySettingsApi();
  const planAll = await applyProxyConfig(cfg.proxy, apiAll);
  assert.equal(planAll.action, 'set');
  assert.equal(planAll.effectiveMode, 'direct');
  assert.equal(planAll.disabled, true);
  assert.equal(planAll.fallback, false);
  assert.equal(planAll.reason, 'proxy_disabled');
  assert.deepEqual(apiAll.calls[0], {
    op: 'set',
    opts: { value: { mode: 'direct' }, scope: 'regular' },
  });

  // Disabled proxy must not supply proxy auth credentials
  assert.equal(
    findProxyCredentials(cfg.proxy, { host: '127.0.0.1', port: 7890 }),
    null
  );
  const auth = createProxyAuthController(async () => cfg);
  const authResp = await new Promise((resolve) =>
    auth.handleAuthRequired(
      { isProxy: true, requestId: 'req-off', challenger: { host: '127.0.0.1', port: 7890 } },
      resolve
    )
  );
  assert.deepEqual(authResp, {});

  cfg.proxy.mode = 'auto';
  const apiAuto = createMockProxySettingsApi();
  const planAuto = await applyProxyConfig(cfg.proxy, apiAuto);
  assert.equal(planAuto.action, 'set');
  assert.equal(planAuto.effectiveMode, 'direct');
  assert.equal(planAuto.disabled, true);
  assert.equal(planAuto.reason, 'proxy_disabled');
  assert.deepEqual(apiAuto.calls[0], {
    op: 'set',
    opts: { value: { mode: 'direct' }, scope: 'regular' },
  });

  // Re-enabling immediately restores active auto rules
  cfg.proxy.enabled = true;
  const apiReenabled = createMockProxySettingsApi();
  const planReenabled = await applyProxyConfig(cfg.proxy, apiReenabled);
  assert.equal(planReenabled.action, 'set');
  assert.equal(planReenabled.effectiveMode, 'auto');
  assert.equal(planReenabled.disabled, false);
  assert.equal(apiReenabled.calls[0].op, 'set');
});

test('auto mode with proxy configured but no rules still uses original network', async () => {
  const cfg = normalizeConfig({
    proxy: {
      mode: 'auto',
      activeProfileId: 'p1',
      autoDefaultAction: 'proxy',
      profiles: [
        {
          id: 'p1',
          name: 'Local HTTP',
          scheme: 'http',
          host: '127.0.0.1',
          port: 7890,
        },
      ],
      rules: [],
    },
  });

  const api = createMockProxySettingsApi();
  const plan = await applyProxyConfig(cfg.proxy, api);
  assert.equal(plan.effectiveMode, 'system');
  assert.equal(plan.fallback, false);
  assert.equal(plan.reason, 'no_rules_original_network');
  assert.equal(api.calls[0].op, 'clear');
});

test('all mode without configured or valid proxy falls back to original network', async () => {
  const emptyCfg = createDefaultConfig();
  emptyCfg.proxy.mode = 'all';

  const api1 = createMockProxySettingsApi();
  const plan1 = await applyProxyConfig(emptyCfg.proxy, api1);
  assert.equal(plan1.effectiveMode, 'system');
  assert.equal(plan1.fallback, true);
  assert.equal(plan1.reason, 'no_valid_proxy');
  assert.equal(api1.calls[0].op, 'clear');

  const badConfigs = [
    { scheme: 'http', host: '', port: 8080 },
    { scheme: 'http', host: 'http://127.0.0.1', port: 8080 },
    { scheme: 'socks5', host: '127.0.0.1', port: 0 },
    { scheme: 'socks5', host: '127.0.0.1', port: 70000 },
  ];

  for (const bad of badConfigs) {
    assert.equal(isValidProxyProfile(bad), false);
    const cfg = normalizeConfig({
      proxy: {
        mode: 'all',
        activeProfileId: 'p1',
        profiles: [{ id: 'p1', name: 'Bad', ...bad }],
      },
    });
    const api = createMockProxySettingsApi();
    const plan = await applyProxyConfig(cfg.proxy, api);
    assert.equal(plan.effectiveMode, 'system');
    assert.equal(plan.fallback, true);
    assert.equal(api.calls[0].op, 'clear');
  }
});

test('all mode forces all websites through proxy ignoring bypassList, and supports <-loopback>', async () => {
  const cfg = normalizeConfig({
    proxy: {
      mode: 'all',
      activeProfileId: 'p1',
      forceIncludeLoopback: false,
      profiles: [
        {
          id: 'p1',
          name: 'Local SOCKS5',
          scheme: 'socks5',
          host: '127.0.0.1',
          port: 1080,
          bypassList: ['localhost', '127.0.0.1', '*.corp.local'],
        },
      ],
    },
  });

  const api = createMockProxySettingsApi();
  const plan = await applyProxyConfig(cfg.proxy, api);
  assert.equal(plan.effectiveMode, 'all');
  assert.equal(plan.fallback, false);
  assert.equal(api.calls[0].op, 'set');
  assert.deepEqual(api.calls[0].opts.value, {
    mode: 'fixed_servers',
    rules: {
      singleProxy: { scheme: 'socks5', host: '127.0.0.1', port: 1080 },
      bypassList: [],
    },
  });

  // With forceIncludeLoopback enabled -> includes <-loopback>
  cfg.proxy.forceIncludeLoopback = true;
  const api2 = createMockProxySettingsApi();
  const plan2 = await applyProxyConfig(cfg.proxy, api2);
  assert.equal(plan2.effectiveMode, 'all');
  assert.deepEqual(api2.calls[0].opts.value.rules.bypassList, ['<-loopback>']);
});

test('legacy mode values normalize cleanly to two modes (auto / all)', () => {
  assert.equal(normalizeConfig({ proxy: { mode: 'system' } }).proxy.mode, 'auto');
  assert.equal(normalizeConfig({ proxy: { mode: 'fixed' } }).proxy.mode, 'all');
  assert.equal(normalizeConfig({ proxy: { mode: 'force' } }).proxy.mode, 'all');
});

test('auto mode with proxy rules but no valid proxy falls back to original network with fallback flag', async () => {
  const cfg = normalizeConfig({
    proxy: {
      mode: 'auto',
      profiles: [],
      rules: [{ id: 'r1', pattern: '*.example.com', action: 'proxy', enabled: true }],
    },
  });

  const api = createMockProxySettingsApi();
  const plan = await applyProxyConfig(cfg.proxy, api);
  assert.equal(plan.effectiveMode, 'system');
  assert.equal(plan.fallback, true);
  assert.equal(plan.reason, 'no_valid_proxy_in_auto');
  assert.equal(api.calls[0].op, 'clear');
});

test('auto mode PAC script evaluates wildcards, regex, bypass CIDR, and IPv6 correctly', () => {
  const cfg = normalizeConfig({
    proxy: {
      mode: 'auto',
      activeProfileId: 'p_socks',
      profiles: [
        {
          id: 'p_socks',
          name: 'Socks5',
          scheme: 'socks5',
          host: '127.0.0.1',
          port: 1080,
          bypassList: ['localhost', '<local>', '192.168.0.0/16', 'skip.example.com'],
        },
        {
          id: 'p_ipv6',
          name: 'IPv6 HTTP',
          scheme: 'http',
          host: '[::1]',
          port: 8888,
          bypassList: [],
        },
      ],
      rules: [
        { id: 'r2', pattern: '*.example.com', profileId: '', enabled: true },
        { id: 'r3', pattern: '/^https:\\/\\/ipv6\\.test\\//', profileId: 'p_ipv6', enabled: true },
        { id: 'r4', pattern: '192.168.*', profileId: '', enabled: true },
        { id: 'r5', pattern: 'disabled.org', profileId: '', enabled: false },
      ],
    },
  });

  const plan = resolveProxyPlan(cfg.proxy);
  assert.equal(plan.effectiveMode, 'auto');
  assert.equal(plan.chromeProxyValue.mode, 'pac_script');

  const pac = generatePacScript(cfg.proxy);
  assert.equal(evalPac(pac, 'https://example.com/', 'example.com'), 'SOCKS5 127.0.0.1:1080');
  assert.equal(evalPac(pac, 'https://a.b.example.com/', 'a.b.example.com'), 'SOCKS5 127.0.0.1:1080');
  assert.equal(evalPac(pac, 'https://skip.example.com/', 'skip.example.com'), 'DIRECT');
  assert.equal(evalPac(pac, 'http://192.168.1.50/', '192.168.1.50'), 'DIRECT');
  assert.equal(evalPac(pac, 'https://ipv6.test/path', 'ipv6.test'), 'PROXY [::1]:8888');
  assert.equal(evalPac(pac, 'https://disabled.org/', 'disabled.org'), 'DIRECT');
  assert.equal(evalPac(pac, 'https://unmatched.net/', 'unmatched.net'), 'DIRECT');

  const preview = testUrlRouting(cfg.proxy, 'sub.example.com');
  assert.equal(preview.valid, true);
  assert.equal(preview.directive, 'SOCKS5 127.0.0.1:1080');
  assert.equal(preview.matchedRule.id, 'r2');

  const bypassedPreview = testUrlRouting(cfg.proxy, 'skip.example.com');
  assert.equal(bypassedPreview.directive, 'DIRECT');
  assert.equal(bypassedPreview.bypassed, true);
});

test('parseProxyInput auto-recognizes full proxy URIs, credentials, IPv6, and shorthand formats', () => {
  const httpsAuth = parseProxyInput(
    '  https://demo_user:demo_token_1234567890@203.0.113.10:8443/  '
  );
  assert.equal(httpsAuth.ok, true);
  assert.equal(httpsAuth.scheme, 'https');
  assert.equal(httpsAuth.host, '203.0.113.10');
  assert.equal(httpsAuth.port, 8443);
  assert.equal(httpsAuth.username, 'demo_user');
  assert.equal(httpsAuth.password, 'demo_token_1234567890');
  assert.equal(isIpAddress(httpsAuth.host), true);

  // Raw "@" inside password splits on last "@"
  const rawAtPass = parseProxyInput('http://user:p@ss@proxy.example.com:8080');
  assert.equal(rawAtPass.ok, true);
  assert.equal(rawAtPass.username, 'user');
  assert.equal(rawAtPass.password, 'p@ss');
  assert.equal(rawAtPass.host, 'proxy.example.com');
  assert.equal(rawAtPass.port, 8080);
  assert.equal(isIpAddress(rawAtPass.host), false);

  // socks alias & IPv6
  const socks = parseProxyInput('socks5h://[::1]:1080');
  assert.equal(socks.ok, true);
  assert.equal(socks.scheme, 'socks5');
  assert.equal(socks.host, '::1');
  assert.equal(socks.port, 1080);

  // Shorthand host:port and host:port:user:pass
  const short1 = parseProxyInput('127.0.0.1:7890');
  assert.equal(short1.ok, true);
  assert.equal(short1.scheme, 'http');
  assert.equal(short1.host, '127.0.0.1');
  assert.equal(short1.port, 7890);

  const short2 = parseProxyInput('203.0.113.10:8443:alice:sec:ret');
  assert.equal(short2.ok, true);
  assert.equal(short2.host, '203.0.113.10');
  assert.equal(short2.port, 8443);
  assert.equal(short2.username, 'alice');
  assert.equal(short2.password, 'sec:ret');

  // Invalid inputs
  assert.equal(parseProxyInput('').ok, false);
  assert.equal(parseProxyInput('ftp://127.0.0.1:21').ok, false);
  assert.equal(parseProxyInput('127.0.0.1:99999').ok, false);
});

test('parseBatchRulePatterns handles multi-line, delimiters, comments, regex, and deduplication', () => {
  const input = `
    # 常用开发站点
    *.github.com
    *.google.com, openai.com；claude.ai
    // 注释行
    *.GITHUB.com   # 大小写重复
    /^https:\\/\\/api\\.example\\.com\\/(v1|v2)/
    /[invalid-regex/
  `;
  const { valid, invalid } = parseBatchRulePatterns(input);
  assert.deepEqual(valid, [
    '*.github.com',
    '*.google.com',
    'openai.com',
    'claude.ai',
    '/^https:\\/\\/api\\.example\\.com\\/(v1|v2)/',
  ]);
  assert.deepEqual(invalid, ['/[invalid-regex/']);
});

test('suggestRulePatterns generates clean 1-click candidates including multi-part TLDs and IPs', () => {
  assert.deepEqual(suggestRulePatterns('www.github.com'), ['*.github.com', 'www.github.com']);
  assert.deepEqual(suggestRulePatterns('api.github.com'), [
    '*.github.com',
    '*.api.github.com',
    'api.github.com',
  ]);
  assert.deepEqual(suggestRulePatterns('news.sina.com.cn'), [
    '*.sina.com.cn',
    '*.news.sina.com.cn',
    'news.sina.com.cn',
  ]);
  assert.deepEqual(suggestRulePatterns('com.cn'), ['com.cn']);
  assert.deepEqual(suggestRulePatterns('192.168.1.10'), ['192.168.1.10']);
  assert.deepEqual(suggestRulePatterns('[::1]'), ['::1']);
  assert.deepEqual(suggestRulePatterns('intranet'), ['intranet']);
});

test('proxy auth supplies credentials for HTTP/HTTPS proxy and prevents infinite retry loops', async () => {
  const cfg = normalizeConfig({
    proxy: {
      mode: 'all',
      activeProfileId: 'p1',
      profiles: [
        {
          id: 'p1',
          name: 'Corp HTTP',
          scheme: 'http',
          host: 'proxy.corp.local',
          port: 8080,
          username: 'alice',
          password: 'secret',
        },
        {
          id: 'p2',
          name: 'Socks5',
          scheme: 'socks5',
          host: 'socks.corp.local',
          port: 1080,
          username: 'bob',
          password: 'pwd',
        },
      ],
    },
  });

  assert.deepEqual(
    findProxyCredentials(cfg.proxy, { host: 'proxy.corp.local', port: 8080 }),
    { username: 'alice', password: 'secret' }
  );
  assert.equal(
    findProxyCredentials(cfg.proxy, { host: 'socks.corp.local', port: 1080 }),
    null
  );

  const auth = createProxyAuthController(async () => cfg);
  const callAuth = (details) =>
    new Promise((resolve) => auth.handleAuthRequired(details, resolve));

  const nonProxy = await callAuth({
    isProxy: false,
    requestId: 'req-0',
    challenger: { host: 'proxy.corp.local', port: 8080 },
  });
  assert.deepEqual(nonProxy, {});

  const first = await callAuth({
    isProxy: true,
    requestId: 'req-1',
    challenger: { host: 'proxy.corp.local', port: 8080 },
  });
  assert.deepEqual(first, {
    authCredentials: { username: 'alice', password: 'secret' },
  });

  const second = await callAuth({
    isProxy: true,
    requestId: 'req-1',
    challenger: { host: 'proxy.corp.local', port: 8080 },
  });
  assert.deepEqual(second, {});

  auth.clearRequest('req-1');
  const third = await callAuth({
    isProxy: true,
    requestId: 'req-1',
    challenger: { host: 'proxy.corp.local', port: 8080 },
  });
  assert.deepEqual(third, {
    authCredentials: { username: 'alice', password: 'secret' },
  });
});
