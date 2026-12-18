import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createFailedDomainsTracker,
  extractHostFromUrl,
  findMatchingEnabledRule,
  formatErrorLabel,
  shouldTrackFailedRequest,
} from '../extension/lib/failed-domains.js';

function createMockSessionStorage() {
  const store = {};
  return {
    store,
    async get(keys) {
      const result = {};
      for (const key of keys) {
        if (key in store) {
          result[key] = structuredClone(store[key]);
        }
      }
      return result;
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj)) {
        store[k] = structuredClone(v);
      }
    },
  };
}

test('shouldTrackFailedRequest filters out benign/non-network errors and non-tab requests', () => {
  assert.equal(
    shouldTrackFailedRequest({
      tabId: 10,
      url: 'https://cdn.example.com/app.js',
      error: 'net::ERR_CONNECTION_TIMED_OUT',
    }),
    true
  );

  assert.equal(
    shouldTrackFailedRequest({
      tabId: 10,
      url: 'wss://ws.example.com/socket',
      error: 'net::ERR_CONNECTION_RESET',
    }),
    true
  );

  // Ignored benign errors
  for (const err of [
    'net::ERR_ABORTED',
    'net::ERR_BLOCKED_BY_CLIENT',
    'net::ERR_BLOCKED_BY_RESPONSE',
    'net::ERR_CACHE_MISS',
  ]) {
    assert.equal(
      shouldTrackFailedRequest({
        tabId: 10,
        url: 'https://example.com/a.js',
        error: err,
      }),
      false
    );
  }

  // Invalid tabId or non-web schemes
  assert.equal(
    shouldTrackFailedRequest({
      tabId: -1,
      url: 'https://example.com/a.js',
      error: 'net::ERR_CONNECTION_TIMED_OUT',
    }),
    false
  );
  assert.equal(
    shouldTrackFailedRequest({
      tabId: 10,
      url: 'chrome-extension://abc/page.html',
      error: 'net::ERR_CONNECTION_TIMED_OUT',
    }),
    false
  );
});

test('formatErrorLabel and extractHostFromUrl normalize error codes and hostnames cleanly', () => {
  assert.equal(formatErrorLabel('net::ERR_CONNECTION_TIMED_OUT'), '连接超时');
  assert.equal(formatErrorLabel('net::ERR_NAME_NOT_RESOLVED'), '域名解析失败');
  assert.equal(formatErrorLabel('net::ERR_CERT_AUTHORITY_INVALID'), '证书校验失败');
  assert.equal(formatErrorLabel('net::ERR_SSL_PROTOCOL_ERROR'), 'SSL 协议错误');

  assert.equal(extractHostFromUrl('https://API.Example.COM:8443/v1/data'), 'api.example.com');
  assert.equal(extractHostFromUrl('http://[::1]:8080/test'), '::1');
  assert.equal(extractHostFromUrl('chrome://settings'), '');
});

test('failedDomainsTracker aggregates per-tab domains, sorts main_frame & counts first, and clears on navigation', async () => {
  const tracker = createFailedDomainsTracker();

  tracker.recordError({
    tabId: 5,
    url: 'https://cdn.blocked.org/a.js',
    error: 'net::ERR_CONNECTION_TIMED_OUT',
    type: 'script',
    timeStamp: 1000,
  });
  tracker.recordError({
    tabId: 5,
    url: 'https://cdn.blocked.org/b.css',
    error: 'net::ERR_CONNECTION_RESET',
    type: 'stylesheet',
    timeStamp: 1200,
  });
  tracker.recordError({
    tabId: 5,
    url: 'https://api.blocked.org/v1',
    error: 'net::ERR_NAME_NOT_RESOLVED',
    type: 'xmlhttprequest',
    timeStamp: 1300,
  });
  tracker.recordError({
    tabId: 5,
    url: 'https://main.blocked.org/',
    error: 'net::ERR_CONNECTION_TIMED_OUT',
    type: 'main_frame',
    timeStamp: 1100,
  });
  // Separate tab
  tracker.recordError({
    tabId: 6,
    url: 'https://other.org/img.png',
    error: 'net::ERR_CONNECTION_REFUSED',
    type: 'image',
    timeStamp: 1400,
  });

  const tab5 = await tracker.getTabFailures(5);
  assert.equal(tab5.length, 3);
  assert.equal(tab5[0].host, 'main.blocked.org'); // main_frame prioritized first
  assert.equal(tab5[1].host, 'cdn.blocked.org');  // higher count (2) next
  assert.equal(tab5[1].count, 2);
  assert.deepEqual(tab5[1].resourceTypes, ['script', 'stylesheet']);
  assert.equal(tab5[1].errorLabel, '连接被重置');
  assert.equal(tab5[2].host, 'api.blocked.org');

  assert.equal(tracker.getTabFailureCount(6), 1);

  tracker.clearTab(5);
  assert.deepEqual(await tracker.getTabFailures(5), []);
  assert.equal(tracker.getTabFailureCount(6), 1);
});

test('failedDomainsTracker persists and hydrates across service worker restarts via session storage', async () => {
  const storageArea = createMockSessionStorage();
  const tracker1 = createFailedDomainsTracker({ storageArea });

  tracker1.recordError({
    tabId: 42,
    url: 'https://fonts.gstatic.com/s/roboto.woff2',
    error: 'net::ERR_CONNECTION_TIMED_OUT',
    type: 'font',
    timeStamp: 2000,
  });
  await tracker1.flushPersist();

  // Simulate MV3 service worker restart with a fresh tracker instance
  const tracker2 = createFailedDomainsTracker({ storageArea });
  const restored = await tracker2.getTabFailures(42);
  assert.equal(restored.length, 1);
  assert.equal(restored[0].host, 'fonts.gstatic.com');
  assert.equal(restored[0].errorLabel, '连接超时');
  assert.deepEqual(restored[0].resourceTypes, ['font']);
});

test('findMatchingEnabledRule detects already-covered domains and ignores disabled rules', () => {
  const rules = [
    { id: 'r1', pattern: '*.googleapis.com', profileId: '', enabled: true },
    { id: 'r2', pattern: 'disabled.example.com', profileId: '', enabled: false },
    { id: 'r3', pattern: '/^https:\\/\\/api\\.custom\\.io\\//', profileId: '', enabled: true },
  ];

  assert.equal(findMatchingEnabledRule(rules, 'fonts.googleapis.com')?.id, 'r1');
  assert.equal(findMatchingEnabledRule(rules, 'googleapis.com')?.id, 'r1');
  assert.equal(findMatchingEnabledRule(rules, 'disabled.example.com'), null);
  assert.equal(
    findMatchingEnabledRule(rules, 'api.custom.io', 'https://api.custom.io/v1/user')?.id,
    'r3'
  );
  assert.equal(findMatchingEnabledRule(rules, 'unmatched.org'), null);
});
