#!/usr/bin/env node
/**
 * Feishu-identity CLI for the EasyCode skill marketplace publisher workflow.
 *
 * Commands:
 *   login                                   browser Feishu OAuth -> local JWT store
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
import { homedir } from 'node:os';
import path, { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

const MARKET_ORIGIN = 'https://skills.deepvlab.ai';
const AUTH_ORIGIN = 'https://api-code.deepvlab.ai';
const AUTHORIZE_URL = 'https://accounts.feishu.cn/open-apis/authen/v1/authorize';
const REDIRECT_PORT = 7863;
const REDIRECT_URI = `http://localhost:${REDIRECT_PORT}/callback`;
const TOKEN_STORE = path.join(homedir(), '.easycode-market', 'auth.json');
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
      default:
        err('Usage: login | logout | whoami | request-publish | submit <zip> [--notes t] | submissions [--status s]'
          + ' | publishers [--status s] | approve-publisher <openId> | revoke-publisher <openId> | review <id> approve|reject [--note t]');
        return 2;
    }
  } catch (error) {
    err(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
    return 1;
  }
}

export { run, TOKEN_STORE, MARKET_ORIGIN, AUTH_ORIGIN, resolveAppId, exchangeCodeForToken, jwtFromFeishuToken, loadToken };

const mainModule = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (mainModule === import.meta.url) {
  process.exitCode = await run(process.argv.slice(2));
}
