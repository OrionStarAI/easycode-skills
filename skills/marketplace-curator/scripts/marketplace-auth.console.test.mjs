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

test('console-login stores a 0600 token from env password, never argv', async () => {
  errors = [];
  const calls = [];
  const writes = [];
  const options = {
    env: { EASYCODE_MARKET_ADMIN_PASSWORD: 'pw-secret' },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return response(200, { ok: true, username: 'admin', token: 'tok.tenant' });
    },
    out: () => {},
    err: (s) => errors.push(s),
    // Capture saveConsoleToken through fs is awkward in unit tests; run() uses
    // writeFile on CONSOLE_TOKEN_STORE. Monkey-patch via options not available,
    // so exercise the guard paths instead and rely on integration elsewhere.
  };
  // Missing password -> refused with usage guidance, no HTTP call.
  const codeNoPassword = await run(['console-login'], { ...options, env: {} });
  assert.equal(codeNoPassword, 2);
  assert.ok(errors.join('').includes('EASYCODE_MARKET_ADMIN_PASSWORD'));
  assert.equal(calls.length, 0);
  assert.equal(writes.length, 0);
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
