import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run, CONSOLE_TOKEN_STORE } from './marketplace-auth.mjs';

const response = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

function cliOptions(calls, fetchImpl) {
  return {
    env: { EASYCODE_MARKET_CONSOLE_TOKEN: 'console-token-abc' },
    fetchImpl: fetchImpl ?? (async (url, options) => { calls.push({ url, options }); return response(200, {}); }),
    out: () => {},
    err: (s) => errors.push(s),
  };
}

let errors;

test('console-login without password starts the device flow (no env secret needed)', async () => {
  errors = [];
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.endsWith('/api/cli/device/start')) {
      return response(200, { ok: true, request_id: 'dev-1', expires_in: 600, interval: 3 });
    }
    // First poll: pending. Second poll: approved.
    if (url.endsWith('/api/cli/device/poll')) {
      const count = calls.filter((u) => u.endsWith('/api/cli/device/poll')).length;
      return response(200, count === 1
        ? { ok: true, status: 'pending', interval: 3 }
        : { ok: true, status: 'approved', token: 'ecm_device-token', username: 'admin' });
    }
    return response(404, {});
  };
  const options = {
    env: {},
    fetchImpl,
    out: () => {},
    err: (s) => errors.push(s),
    consoleStorePath: '/tmp/easycode-market-test/console-token.json',
  };
  // Speed up the poll loop by stubbing setTimeout through a short interval.
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms) => realSetTimeout(fn, Math.min(ms, 5));
  try {
    const code = await run(['console-login'], options);
    assert.equal(code, 0);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  assert.ok(calls.some((u) => u.endsWith('/api/cli/device/start')));
  assert.ok(errors.join('').includes('Open the URL above'));
});

test('console-login --password fallback still works without env', async () => {
  errors = [];
  const calls = [];
  const options = {
    env: {},
    fetchImpl: async (url, init) => {
      calls.push({ url, body: init?.body });
      return response(200, { ok: true, username: 'admin', token: 'tok.tenant' });
    },
    out: () => {},
    err: (s) => errors.push(s),
  };
  const passwordOptions = { ...options, consoleStorePath: '/tmp/easycode-market-test/console-token.json' };
  const code = await run(['console-login', '--password', '--username', 'admin'], passwordOptions);
  assert.equal(code, 0);
  const login = calls.find((c) => c.url.endsWith('/api/admin/auth/login'));
  assert.ok(login, 'password login endpoint called');
});

test('skills command hits public list endpoint with bearer header', async () => {
  errors = [];
  const calls = [];
  const code = await run(['skills'], cliOptions(calls, async (url, options) => {
    calls.push({ url, options });
    return response(200, { skills: [
      { id: 1, name: 'pptx', displayName: 'PPT 演示文稿', version: '1.0', category: '演示', active: true, deleted: false, featured: true, installCount: 91 },
      { id: 2, name: 'draw', displayName: '画图', version: '0.9', category: '工具', active: false, deleted: false, featured: false, installCount: 3 },
    ] });
  }));
  assert.equal(code, 0);
  assert.equal(calls[0].url, 'https://skills.deepvlab.ai/api/skills?sort=name');
  assert.equal(calls[0].options.headers.authorization, 'Bearer console-token-abc');
});

test('skill-update sends multipart PATCH to the admin endpoint', async () => {
  errors = [];
  const calls = [];
  const code = await run(['skill-update', '12', '--active', 'false', '--featured', 'true'], cliOptions(calls, async (url, options) => {
    calls.push({ url, options });
    return response(200, { ok: true });
  }));
  assert.equal(code, 0);
  assert.equal(calls[0].url, 'https://skills.deepvlab.ai/api/admin/skills/12');
  assert.equal(calls[0].options.method, 'PATCH');
  assert.ok(calls[0].options.body instanceof FormData);
  assert.equal(calls[0].options.body.get('is_active'), 'false');
  assert.equal(calls[0].options.body.get('is_featured'), 'true');
});

test('skill-delete defaults to soft delete, --hard destroys', async () => {
  errors = [];
  const calls = [];
  const options = cliOptions(calls);
  await run(['skill-delete', '7'], options);
  await run(['skill-delete', '7', '--hard'], options);
  assert.equal(calls[0].url, 'https://skills.deepvlab.ai/api/admin/skills/7');
  assert.equal(calls[0].options.method, 'DELETE');
  assert.equal(calls[1].url, 'https://skills.deepvlab.ai/api/admin/skills/7/destroy');
});

test('missing console token fails fast with guidance', async () => {
  errors = [];
  const calls = [];
  const code = await run(['skills'], {
    env: {},
    consoleStorePath: '/tmp/easycode-market-test/absent-console-token.json',
    fetchImpl: async () => { calls.push(1); return response(200, {}); },
    out: () => {},
    err: (s) => errors.push(s),
  });
  assert.equal(code, 2);
  assert.equal(calls.length, 0);
  assert.ok(errors.join('').includes('console-login'));
});

test('401 from the API prompts re-login instead of printing the token', async () => {
  errors = [];
  const code = await run(['skills'], cliOptions([], async () => response(401, { error: 'Not authenticated or session expired' })));
  assert.equal(code, 2);
  assert.ok(errors.join('').includes('console-login'));
  assert.ok(!errors.join('').includes('console-token-abc'));
});

test('flagPairs parses --key value pairs', async () => {
  const { flagPairs } = await import('./marketplace-auth.mjs');
  assert.deepEqual(
    flagPairs(['--active', 'false', '--featured', 'true', '--hard', '--q', 'ppt']),
    { active: 'false', featured: 'true', q: 'ppt' },
  );
});
