#!/usr/bin/env node
/**
 * Feishu-identity CLI for the EasyCode skill marketplace publisher workflow.
 *
 * Commands:
 *   login                                   browser Feishu OAuth -> local JWT store
 *   console-login                           admin console login (password via env, token -> local store)
 *   console-logout                          drop the stored admin console token
 *   skills [--q <kw>] [--all]               (admin) list/search marketplace skills (incl. off-shelf when --all)
 *   skill-get <id>                          (admin) fetch one skill's admin detail
 *   skill-update <id> [fields]              (admin) patch metadata / shelf state
 *       fields: --name-zh t --name-en t --desc-zh t --desc-en t --category c
 *               --tags a,b --version v --author a --featured true|false
 *               --active true|false (上架/下架) --sort-order n
 *   skill-upload <zip> [--category c]       (admin) upload a skill package ZIP
 *   skill-delete <id> [--hard]              (admin) soft delete (restore-able) or destroy
 *   skill-restore <id>                      (admin) restore a soft-deleted skill
 *   whoami                                  identity + publish permission status
 *   request-publish                         apply for publisher permission
 *   submissions [--status <s>]              list submissions (own, or all for admins)
 *   submit <zip> [--notes <text>]           upload a skill package for review
 *   publishers [--status <s>]               (admin, console session) list publisher permissions
 *   approve-publisher <openId>              (admin, console session) grant publish permission
 *   revoke-publisher <openId>               (admin, console session) revoke publish permission
 *   review <id> approve|reject [--note t]   (admin, console session) review; approve auto-publishes
 *
 * JWT is stored with mode 0600 in ~/.easycode-market/auth.json and never
 * accepted from argv. EASYCODE_MARKET_JWT can inject a token for scripting.
 */

import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path, { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

const MARKET_ORIGIN = 'https://skills.deepvlab.ai';
const AUTH_ORIGIN = 'https://api-code.deepvlab.ai';
const AUTHORIZE_URL = 'https://accounts.feishu.cn/open-apis/authen/v1/authorize';
const REDIRECT_PORT = 7863;
const REDIRECT_URI = `http://localhost:${REDIRECT_PORT}/callback`;
const TOKEN_STORE = path.join(homedir(), '.easycode-market', 'auth.json');
const CONSOLE_TOKEN_STORE = path.join(homedir(), '.easycode-market', 'console-token.json');
const CLIENT_CONFIG_TTL_MS = 60_000;

function out(value) { console.log(value); }
function err(value) { console.error(value); }

async function loadToken(env) {
  const injected = (env.EASYCODE_MARKET_JWT ?? '').trim();
  if (injected) return { accessToken: injected };
  try {
    const stored = JSON.parse(await readFile(TOKEN_STORE, 'utf8'));
    return stored.accessToken ? stored : null;
  } catch {
    return null;
  }
}

async function saveToken(payload) {
  await mkdir(path.dirname(TOKEN_STORE), { recursive: true });
  await writeFile(TOKEN_STORE, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
}

async function loadConsoleToken(env, options = {}) {
  const injected = (env.EASYCODE_MARKET_CONSOLE_TOKEN ?? '').trim();
  if (injected) return injected;
  const storePath = options.consoleStorePath ?? CONSOLE_TOKEN_STORE;
  try {
    const stored = JSON.parse(await readFile(storePath, 'utf8'));
    return typeof stored.token === 'string' && stored.token ? stored.token : null;
  } catch {
    return null;
  }
}

async function saveConsoleToken(token, username, options = {}) {
  const storePath = options.consoleStorePath ?? CONSOLE_TOKEN_STORE;
  await mkdir(path.dirname(storePath), { recursive: true });
  const payload = { token, username: username ?? null, obtainedAt: new Date().toISOString() };
  await writeFile(storePath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
}

async function fetchJson(url, options = {}, fetchImpl = fetch) {
  const response = await fetchImpl(url, {
    ...options,
    headers: { accept: 'application/json', ...(options.headers ?? {}) },
    signal: AbortSignal.timeout(30_000),
  });
  let body = {};
  try { body = await response.json(); } catch { /* non-JSON body */ }
  return { ok: response.ok, status: response.status, body };
}

async function resolveAppId(authOrigin, cache, now) {
  if (cache.appId && now() - cache.fetchedAt < CLIENT_CONFIG_TTL_MS) return cache.appId;
  const { ok, body } = await fetchJson(`${authOrigin}/api/config/client`);
  const appId = body?.data?.feishu?.appId;
  if (!ok || typeof appId !== 'string' || !/^cli_[A-Za-z0-9]+$/.test(appId)) {
    throw new Error('unable to resolve Feishu appId from /api/config/client');
  }
  cache.appId = appId;
  cache.fetchedAt = now();
  return appId;
}

async function exchangeCodeForToken({ code, appId, authOrigin, fetchImpl = fetch }) {
  const exchanged = await fetchJson(`${authOrigin}/api/auth/feishu/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, state: 'cli', redirect_uri: REDIRECT_URI, app_id: appId }),
  }, fetchImpl);
  const accessToken = exchanged.body?.access_token ?? exchanged.body?.data?.access_token;
  if (!exchanged.ok || typeof accessToken !== 'string' || !accessToken) {
    throw new Error(`feishu code exchange failed (HTTP ${exchanged.status})`);
  }
  return accessToken;
}

async function jwtFromFeishuToken({ feishuAccessToken, authOrigin, fetchImpl = fetch }) {
  const login = await fetchJson(`${authOrigin}/auth/jwt/feishu-login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ feishuAccessToken, clientInfo: { platform: 'cli', version: '1.0.0' } }),
  }, fetchImpl);
  const accessToken = login.body?.accessToken;
  if (!login.ok || typeof accessToken !== 'string' || !accessToken) {
    throw new Error(`feishu-login failed (HTTP ${login.status}): ${login.body?.error ?? 'unknown error'}`);
  }
  return {
    accessToken,
    refreshToken: login.body?.refreshToken ?? null,
    expiresIn: login.body?.expiresIn ?? null,
    obtainedAt: new Date().toISOString(),
    user: login.body?.user ?? null,
  };
}

async function authorizeInBrowser(appId) {
  const state = randomBytes(16).toString('hex');
  const authorizeUrl = `${AUTHORIZE_URL}?app_id=${encodeURIComponent(appId)}`
    + `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&state=${state}`;
  const codePromise = new Promise((resolve, reject) => {
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? '/', `http://localhost:${REDIRECT_PORT}`);
      if (url.pathname !== '/callback') {
        response.writeHead(404).end();
        return;
      }
      const timeout = setTimeout(() => {
        reject(new Error('login timed out waiting for the Feishu callback'));
        server.close();
      }, 300_000);
      clearTimeout(timeout);
      if (url.searchParams.get('state') !== state) {
        response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        response.end('state mismatch — aborting login for safety.');
        reject(new Error('oauth state mismatch'));
        return;
      }
      const code = url.searchParams.get('code');
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><meta charset="utf-8"><body style="font-family:sans-serif;text-align:center;padding-top:4rem"><h2>✅ 登录成功</h2><p>可以关闭这个页面，回到终端继续。</p></body>');
      server.close(() => resolve(code));
      if (!code) reject(new Error('callback carried no authorization code'));
    });
    server.on('error', (error) => reject(new Error(`cannot listen on ${REDIRECT_PORT}: ${error.message}`)));
    server.listen(REDIRECT_PORT, '127.0.0.1');
  });
  out(JSON.stringify({ ok: true, step: 'open-in-browser', url: authorizeUrl }));
  const opener = process.execArgv.length >= 0 ? null : null; // no child_process usage by policy
  if (!opener) {
    err('Open the URL above in a browser signed into Feishu, then approve the login.');
  }
  const code = await codePromise;
  if (!code) throw new Error('empty authorization code');
  return code;
}

/**
 * Admin console API call with the stored console token (Authorization: Bearer).
 * The server accepts the same signed session string via header or cookie, so
 * this grants the full console surface without sharing browser cookies.
 */
async function adminApi(method, pathname, body, options = {}) {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const marketOrigin = options.marketOrigin ?? MARKET_ORIGIN;
  const fail = options.err ?? err;
  const token = await loadConsoleToken(env, options);
  if (!token) {
    fail('Not console-logged-in. Run: node marketplace-auth.mjs console-login');
    return null;
  }
  const headers = {
    authorization: `Bearer ${token}`,
    ...(body instanceof FormData ? {} : body !== undefined ? { 'content-type': 'application/json' } : {}),
  };
  const init = { method, headers };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) init.body = JSON.stringify(body);
  let response;
  try {
    response = await fetchImpl(`${marketOrigin}${pathname}`, { ...init, redirect: 'error', signal: AbortSignal.timeout(120_000) });
  } catch (error) {
    fail(JSON.stringify({ ok: false, error: `network error: ${String(error?.message ?? error)}` }));
    return null;
  }
  let parsed = {};
  try { parsed = await response.json(); } catch { /* non-JSON */ }
  if (response.status === 401) {
    fail('Console token invalid or expired (HTTP 401). Run: node marketplace-auth.mjs console-login');
    return null;
  }
  return { status: response.status, ok: response.ok, body: parsed };
}

/** Parse --key value pairs from flags; returns { [key]: value }. */
function flagPairs(flags) {
  const pairs = {};
  for (let i = 0; i < flags.length; i += 1) {
    const flag = flags[i];
    if (!flag.startsWith('--')) continue;
    const value = flags[i + 1];
    if (value !== undefined && !value.startsWith('--')) {
      pairs[flag.slice(2)] = value;
      i += 1;
    }
  }
  return pairs;
}

/** Build the multipart form /api/admin/upload expects from CLI fields. */
function skillUpdateForm(fields) {
  const form = new FormData();
  const map = {
    'name-zh': 'display_name_zh', 'name-en': 'display_name_en',
    'desc-zh': 'description_zh', 'desc-en': 'description_en',
    category: 'category', tags: 'tags', version: 'version', author: 'author',
    featured: 'is_featured', active: 'is_active', 'sort-order': 'sort_order',
  };
  for (const [cliKey, formKey] of Object.entries(map)) {
    if (fields[cliKey] !== undefined) form.append(formKey, String(fields[cliKey]));
  }
  return form;
}

async function run(argv, options = {}) {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => Date.now());
  const appCache = { appId: null, fetchedAt: 0 };
  const authOrigin = options.authOrigin ?? AUTH_ORIGIN;
  const marketOrigin = options.marketOrigin ?? MARKET_ORIGIN;

  const [command, positional, ...flags] = argv;
  const flagValue = (name) => {
    const index = flags.indexOf(name);
    return index >= 0 && flags[index + 1] ? flags[index + 1] : undefined;
  };

  async function api(method, pathname, body, extraHeaders = {}) {
    const token = await loadToken(env);
    if (!token?.accessToken) {
      err('Not logged in. Run: node marketplace-auth.mjs login');
      return null;
    }
    const headers = {
      authorization: `Bearer ${token.accessToken}`,
      ...(body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}),
      ...extraHeaders,
    };
    const init = { method, headers };
    if (body instanceof FormData) init.body = body;
    else if (body !== undefined) init.body = JSON.stringify(body);
    const response = await fetchImpl(`${marketOrigin}${pathname}`, { ...init, signal: AbortSignal.timeout(120_000) });
    let parsed = {};
    try { parsed = await response.json(); } catch { /* non-JSON */ }
    if (response.status === 403 && typeof parsed?.error === 'string' && parsed.error.includes('admin console session required')) {
      err('管理员接口需要控制台会话（机器人可用范围 = 管理员名单）。请在 https://skills.deepvlab.ai/admin 登录使用控制台；CLI 管理命令待 console-login 支持后开放。');
      return null;
    }
    return { status: response.status, ok: response.ok, body: parsed };
  }

  try {
    switch (command) {
      case 'login': {
        const appId = await resolveAppId(authOrigin, appCache, now);
        const code = await authorizeInBrowser(appId);
        const feishuAccessToken = await exchangeCodeForToken({ code, appId, authOrigin });
        const tokenPayload = await jwtFromFeishuToken({ feishuAccessToken, authOrigin });
        await saveToken(tokenPayload);
        out(JSON.stringify({
          ok: true, openId: tokenPayload.user?.openId ?? null,
          name: tokenPayload.user?.name ?? null, store: TOKEN_STORE,
        }));
        return 0;
      }
      case 'logout': {
        await rm(TOKEN_STORE, { force: true });
        out(JSON.stringify({ ok: true }));
        return 0;
      }
      case 'whoami': {
        const response = await api('GET', '/api/publisher/me');
        if (!response) return 2;
        out(JSON.stringify(response.ok ? { ok: true, ...response.body } : { ok: false, httpStatus: response.status }));
        return response.ok ? 0 : 1;
      }
      case 'request-publish': {
        const response = await api('POST', '/api/publisher/publisher/request', {});
        if (!response) return 2;
        out(JSON.stringify(response.ok ? { ok: true, ...response.body } : { ok: false, httpStatus: response.status }));
        return response.ok ? 0 : 1;
      }
      case 'publishers': {
        const status = flagValue('--status');
        const query = status ? `?status=${encodeURIComponent(status)}` : '';
        const response = await api('GET', `/api/publisher/publishers${query}`);
        if (!response) return 2;
        out(JSON.stringify(response.ok ? { ok: true, ...response.body } : { ok: false, httpStatus: response.status }));
        return response.ok ? 0 : 1;
      }
      case 'approve-publisher':
      case 'revoke-publisher': {
        if (!positional) { err('Usage: approve-publisher <openId>'); return 2; }
        const action = command === 'approve-publisher' ? 'approved' : 'revoked';
        const response = await api('POST', `/api/publisher/publishers/${encodeURIComponent(positional)}/review`, { action });
        if (!response) return 2;
        out(JSON.stringify(response.ok ? { ok: true, ...response.body } : { ok: false, httpStatus: response.status }));
        return response.ok ? 0 : 1;
      }
      case 'submissions': {
        const status = flagValue('--status');
        const query = status ? `?status=${encodeURIComponent(status)}` : '';
        const response = await api('GET', `/api/publisher/submissions${query}`);
        if (!response) return 2;
        out(JSON.stringify(response.ok ? { ok: true, ...response.body } : { ok: false, httpStatus: response.status }));
        return response.ok ? 0 : 1;
      }
      case 'submit': {
        if (!positional) { err('Usage: submit <skill.zip> [--notes "why"]'); return 2; }
        const zipBuffer = await readFile(positional);
        const notes = flagValue('--notes') ?? '';
        const form = new FormData();
        form.append('zip', new Blob([zipBuffer], { type: 'application/zip' }), path.basename(positional));
        if (notes) form.append('notes', notes);
        const response = await api('POST', '/api/publisher/submissions', form);
        if (!response) return 2;
        out(JSON.stringify(response.ok ? { ok: true, ...response.body } : { ok: false, httpStatus: response.status }));
        return response.ok ? 0 : 1;
      }
      case 'review': {
        const decision = flags.find((flag) => flag === 'approve' || flag === 'reject');
        if (!positional || !decision) { err('Usage: review <id> approve|reject [--note "text"]'); return 2; }
        const response = await api('POST', `/api/publisher/submissions/${encodeURIComponent(positional)}/review`, {
          action: decision, note: flagValue('--note') ?? '',
        });
        if (!response) return 2;
        out(JSON.stringify(response.ok ? { ok: true, ...response.body } : { ok: false, httpStatus: response.status }));
        return response.ok ? 0 : 1;
      }
      case 'console-login': {
        // Device authorization flow (gh-cli style): start a device request,
        // the human approves it once in a browser holding the Feishu console
        // session; the server then hands out the 7-day revocable access
        // token which we persist locally (0600). --password falls back to
        // the password login when browser interaction is impossible.
        const password = (env.EASYCODE_MARKET_ADMIN_PASSWORD ?? '').trim();
        if (password || positional === '--password' || flags.includes('--password')) {
          const username = flagValue('--username') ?? env.EASYCODE_MARKET_ADMIN_USER ?? 'admin';
          const login = await fetchJson(`${marketOrigin}/api/admin/auth/login`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ username, password }),
          }, fetchImpl);
          const token = login.body?.token;
          if (!login.ok || typeof token !== 'string' || !token) {
            (options.err ?? err)(JSON.stringify({ ok: false, error: `console login failed (HTTP ${login.status})` }));
            return 1;
          }
          await saveConsoleToken(token, login.body?.username ?? username, options);
          out(JSON.stringify({ ok: true, mode: 'password', username: login.body?.username ?? username, store: options.consoleStorePath ?? CONSOLE_TOKEN_STORE }));
          return 0;
        }
        const started = await fetchJson(`${marketOrigin}/api/cli/device/start`, { method: 'POST' }, fetchImpl);
        if (!started.ok || !started.body?.request_id) {
          (options.err ?? err)(JSON.stringify({ ok: false, error: `device flow start failed (HTTP ${started.status})` }));
          return 1;
        }
        const requestId = started.body.request_id ?? started.body.requestId;
        const approveUrl = `${marketOrigin}/admin/cli-authorize?request_id=${encodeURIComponent(requestId)}`;
        out(JSON.stringify({ ok: true, step: 'open-in-browser', url: approveUrl }));
        (options.err ?? err)('Open the URL above in a browser signed into the console (Feishu), then click 批准接入.');
        const intervalMs = Math.max(1000, Number(started.body.interval ?? 3) * 1000);
        const deadline = Date.now() + Math.max(60_000, Number(started.body.expires_in ?? started.body.expiresIn ?? 600) * 1000);
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, intervalMs));
          const poll = await fetchJson(`${marketOrigin}/api/cli/device/poll`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ request_id: requestId }),
          }, fetchImpl);
          const status = poll.body?.status;
          if (status === 'approved' && typeof poll.body?.token === 'string') {
            await saveConsoleToken(poll.body.token, poll.body.username ?? 'admin', options);
            out(JSON.stringify({ ok: true, mode: 'device', username: poll.body.username ?? 'admin', store: options.consoleStorePath ?? CONSOLE_TOKEN_STORE }));
            return 0;
          }
          if (status === 'denied') {
            (options.err ?? err)(JSON.stringify({ ok: false, error: 'authorization denied in browser' }));
            return 1;
          }
          if (poll.status === 404 || poll.status === 410) {
            (options.err ?? err)(JSON.stringify({ ok: false, error: 'device request expired or unknown; run console-login again' }));
            return 1;
          }
        }
        (options.err ?? err)(JSON.stringify({ ok: false, error: 'device login timed out' }));
        return 1;
      }
      case 'console-logout': {
        await rm(options.consoleStorePath ?? CONSOLE_TOKEN_STORE, { force: true });
        out(JSON.stringify({ ok: true }));
        return 0;
      }
      case 'skills': {
        const q = flagValue('--q');
        const endpoint = q ? `/api/skills?q=${encodeURIComponent(q)}&sort=name` : '/api/skills?sort=name';
        const response = await adminApi('GET', endpoint, undefined, options);
        if (!response) return 2;
        if (!response.ok) { out(JSON.stringify({ ok: false, httpStatus: response.status })); return 1; }
        let skills = Array.isArray(response.body?.skills) ? response.body.skills : [];
        if (!flagPairs(flags).all) skills = skills.filter((s) => s.active && !s.deleted);
        const brief = skills.map((s) => ({
          id: s.id, name: s.name, displayName: s.displayName, version: s.version,
          category: s.category, active: s.active, deleted: s.deleted,
          featured: s.featured, installs: s.installCount,
        }));
        out(JSON.stringify({ ok: true, total: brief.length, skills: brief }));
        return 0;
      }
      case 'skill-get': {
        if (!positional) { err('Usage: skill-get <id>'); return 2; }
        const response = await adminApi('GET', `/api/admin/skills`, undefined, options);
        if (!response) return 2;
        if (!response.ok) { out(JSON.stringify({ ok: false, httpStatus: response.status })); return 1; }
        const skill = (response.body?.skills ?? []).find((s) => String(s.id) === String(positional));
        if (!skill) { out(JSON.stringify({ ok: false, error: `no skill with id ${positional}` })); return 1; }
        out(JSON.stringify({ ok: true, skill }));
        return 0;
      }
      case 'skill-update': {
        if (!positional) { err('Usage: skill-update <id> [--name-zh t] [--name-en t] [--desc-zh t] [--desc-en t] [--category c] [--tags a,b] [--version v] [--author a] [--featured true|false] [--active true|false] [--sort-order n]'); return 2; }
        const fields = flagPairs(flags);
        if (Object.keys(fields).length === 0) { err('skill-update needs at least one --field value'); return 2; }
        const form = skillUpdateForm(fields);
        const response = await adminApi('PATCH', `/api/admin/skills/${encodeURIComponent(positional)}`, form, options);
        if (!response) return 2;
        out(JSON.stringify(response.ok ? { ok: true, id: positional } : { ok: false, httpStatus: response.status, body: response.body }));
        return response.ok ? 0 : 1;
      }
      case 'skill-upload': {
        if (!positional) { err('Usage: skill-upload <zip> [--category c] [--tags a,b] [--author a]'); return 2; }
        const zipBuffer = await readFile(positional);
        const form = new FormData();
        form.append('file', new Blob([zipBuffer]), path.basename(positional));
        const fields = flagPairs(flags);
        for (const key of ['category', 'tags', 'author']) {
          if (fields[key] !== undefined) form.append(key, fields[key]);
        }
        const response = await adminApi('POST', '/api/admin/upload', form, options);
        if (!response) return 2;
        out(JSON.stringify(response.ok ? { ok: true, ...(response.body ?? {}) } : { ok: false, httpStatus: response.status, body: response.body }));
        return response.ok ? 0 : 1;
      }
      case 'skill-delete': {
        if (!positional) { err('Usage: skill-delete <id> [--hard]'); return 2; }
        const hard = flags.includes('--hard');
        const response = await adminApi('DELETE', hard ? `/api/admin/skills/${encodeURIComponent(positional)}/destroy` : `/api/admin/skills/${encodeURIComponent(positional)}`, undefined, options);
        if (!response) return 2;
        out(JSON.stringify(response.ok ? { ok: true, id: positional, hard } : { ok: false, httpStatus: response.status }));
        return response.ok ? 0 : 1;
      }
      case 'skill-restore': {
        if (!positional) { err('Usage: skill-restore <id>'); return 2; }
        const response = await adminApi('POST', `/api/admin/skills/${encodeURIComponent(positional)}/restore`, {}, options);
        if (!response) return 2;
        out(JSON.stringify(response.ok ? { ok: true, id: positional } : { ok: false, httpStatus: response.status }));
        return response.ok ? 0 : 1;
      }
      default:
        err('Usage: login | logout | whoami | request-publish | submit <zip> [--notes t] | submissions [--status s]'
          + ' | publishers [--status s] | approve-publisher <openId> | revoke-publisher <openId> | review <id> approve|reject [--note t]'
          + ' | console-login | console-logout | skills [--q kw] [--all] | skill-get <id> | skill-update <id> [fields]'
          + ' | skill-upload <zip> | skill-delete <id> [--hard] | skill-restore <id>');
        return 2;
    }
  } catch (error) {
    err(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
    return 1;
  }
}

export { run, TOKEN_STORE, CONSOLE_TOKEN_STORE, MARKET_ORIGIN, AUTH_ORIGIN, resolveAppId, exchangeCodeForToken, jwtFromFeishuToken, loadToken, loadConsoleToken, saveConsoleToken, flagPairs, skillUpdateForm };

// Resolve symlinks on argv[1]: installed skills are often symlinked
// (~/.agents/skills/<name> -> repo), and import.meta.url is the real path.
let mainModule = null;
try {
  mainModule = process.argv[1] ? pathToFileURL(realpathSync(path.resolve(process.argv[1]))).href : null;
} catch {
  mainModule = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
}
if (mainModule === import.meta.url) {
  process.exitCode = await run(process.argv.slice(2));
}
