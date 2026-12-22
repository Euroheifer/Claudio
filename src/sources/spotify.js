// Spotify：PKCE 登录 + 搜索，播放由浏览器里的 Web Playback SDK 负责
// - Client ID 是用户自己在 Spotify 开发者后台建的，没有 secret
// - token 存 SQLite prefs.spotify_auth；不写日志，也不放进错误信息
import express from 'express';
import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import * as config from '../config.js';
import * as state from '../state.js';

export const id = 'spotify';
export const label = 'Spotify';
export const router = express.Router();   // 挂在 /api/spotify

const API = process.env.SPOTIFY_API_BASE || 'https://api.spotify.com/v1';
const ACCOUNTS = process.env.SPOTIFY_ACCOUNTS_BASE || 'https://accounts.spotify.com';
const TIMEOUT = Number(process.env.SPOTIFY_TIMEOUT_MS) || 8000;
// 前三个是 Web Playback SDK 要求的，后两个用来指定放哪首
const SCOPES = 'streaming user-read-email user-read-private user-modify-playback-state user-read-playback-state';
const LOGIN_TTL = 10 * 60_000;
const REFRESH_EARLY = 60_000;
const DEVICE_RETRIES = [300, 700, 1200];
const MAX_LIMIT = 10; // 2026-02 起搜索的 limit 上限，超了会报错

const PREF = 'spotify_auth';
const RECONNECT = '去 Settings 里重新连接';

const fail = (status, message, extra) => Object.assign(new Error(message), { status, ...extra });

// ---- token ----

// { clientId, accessToken, refreshToken, expiresAt, user }；换了 Client ID，旧 token 就不算数
function getAuth() {
  const auth = state.getPref(PREF);
  return auth && auth.clientId === config.get('spotifyClientId') ? auth : null;
}

export function ready() {
  return Boolean(getAuth());
}

async function request(url, opts) {
  try {
    const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(TIMEOUT) });
    const text = await r.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* 有些错误是纯文本，播放成功时是空的 */ }
    return { ok: r.ok, status: r.status, retryAfter: Number(r.headers.get('retry-after')), body };
  } catch (e) {
    if (e.name === 'TimeoutError') throw fail(504, 'Spotify 太久没回应，稍后再试');
    throw fail(502, '连不上 Spotify，检查一下网络或代理');
  }
}

async function requestToken(params) {
  const r = await request(`${ACCOUNTS}/api/token`, { method: 'POST', body: new URLSearchParams(params) });
  if (r.ok && r.body?.access_token) {
    return {
      accessToken: r.body.access_token,
      refreshToken: r.body.refresh_token || params.refresh_token,
      expiresAt: Date.now() + (r.body.expires_in ?? 3600) * 1000,
    };
  }
  const code = r.body?.error;
  if (code === 'invalid_grant') throw fail(401, `Spotify 登录已失效，${RECONNECT}`, { code });
  if (code === 'invalid_client') throw fail(502, 'Spotify 不认这个 Client ID，去 Settings 里检查一下');
  throw problem(r);
}

// 同时有几个请求发现 token 过期时只刷新一次：
// refresh token 可能一次性，第二次用旧的会被拒
let refreshing = null;
function refresh(auth) {
  if (refreshing?.token === auth.refreshToken) return refreshing.promise;
  const job = { token: auth.refreshToken };
  job.promise = (async () => {
    // 等待期间用户可能退出或换了账号，那时不能把旧的写回去
    const current = () => state.getPref(PREF)?.refreshToken === auth.refreshToken;
    try {
      const next = { ...auth, ...await requestToken({
        grant_type: 'refresh_token', refresh_token: auth.refreshToken, client_id: auth.clientId,
      }) };
      if (!current()) throw notConnected();
      state.setPref(PREF, next);
      return next;
    } catch (e) {
      if (e.code === 'invalid_grant' && current()) state.setPref(PREF, null);
      throw e;
    } finally {
      if (refreshing === job) refreshing = null;
    }
  })();
  refreshing = job;
  return job.promise;
}

const notConnected = () => fail(401, 'Spotify 还没连接，去 Settings 里连接');

// rejected: 刚被 Spotify 拒掉的 access token，没到期也要换
async function freshAuth(rejected) {
  const auth = getAuth();
  if (!auth) throw notConnected();
  const usable = auth.accessToken !== rejected && auth.expiresAt - Date.now() > REFRESH_EARLY;
  return usable ? auth : refresh(auth);
}

// ---- Web API ----

function problem({ status, body, retryAfter }) {
  const reason = body?.error?.reason ?? body?.reason;
  if (status === 401) return fail(401, `Spotify 登录已失效，${RECONNECT}`);
  if (status === 403) {
    return fail(403, reason === 'PREMIUM_REQUIRED' || /premium/i.test(body?.error?.message)
      ? '需要 Spotify Premium 才能播放'
      // 没加白名单、应用主人没有 Premium 也是 403，而且不一定说原因
      : 'Spotify 拒绝了这个账号：需要 Premium，并且要在开发者后台的 User Management 里加上它');
  }
  if (status === 429) {
    if (reason === 'QUOTA_EXCEEDED') return fail(429, 'Spotify 的请求配额用完了，过一阵再试');
    const wait = retryAfter > 90 ? `${Math.ceil(retryAfter / 60)} 分钟` : `${Math.ceil(retryAfter) || 30} 秒`;
    return fail(429, `Spotify 请求太频繁，${wait}后再试`);
  }
  return fail(status === 404 ? 404 : 502, `Spotify 返回错误 ${status}，稍后再试`);
}

const send = (accessToken, path, { method, body } = {}) => request(API + path, {
  method,
  headers: { Authorization: `Bearer ${accessToken}`, ...(body && { 'Content-Type': 'application/json' }) },
  body: body && JSON.stringify(body),
});

async function call(path, opts) {
  const { accessToken } = await freshAuth();
  let r = await send(accessToken, path, opts);
  if (r.status === 401) r = await send((await freshAuth(accessToken)).accessToken, path, opts);
  if (!r.ok) throw problem(r);
  return r.body;
}

// 不传 market：用的是用户 token，Spotify 会按账号所在地区来，传了反而可能对不上
export async function search(query, { limit = 10 } = {}) {
  const params = new URLSearchParams({
    q: query, type: 'track', limit: Math.min(MAX_LIMIT, Math.max(1, limit)),
  });
  const body = await call(`/search?${params}`);
  return (body?.tracks?.items ?? [])
    .filter(t => t?.uri && t.is_playable !== false)
    .map(t => ({
      source: id,
      id: t.uri,
      name: t.name,
      artists: (t.artists ?? []).map(a => a.name),
      album: t.album?.name ?? null,
      duration: t.duration_ms ?? null,
    }));
}

let lastPlay = 0;
async function play({ deviceId, uri, positionMs }) {
  const turn = ++lastPlay;
  for (let i = 0; ; i++) {
    try {
      return await call(`/me/player/play?device_id=${encodeURIComponent(deviceId)}`, {
        method: 'PUT', body: { uris: [uri], position_ms: Math.floor(positionMs) },
      });
    } catch (e) {
      if (e.status !== 404) throw e;
      if (i === DEVICE_RETRIES.length) throw fail(404, 'Spotify 还没认出这个播放器，刷新页面再试');
    }
    // SDK 刚就绪时，Spotify 那边要过一会儿才认得这个设备
    await sleep(DEVICE_RETRIES[i]);
    if (turn !== lastPlay) throw fail(409, '已经换成别的歌了');
  }
}

// ---- 登录 ----

const pending = new Map(); // state → { verifier, clientId, redirectUri, expires }

// Spotify 不接受 localhost，只认 127.0.0.1
const redirectUri = req => `http://127.0.0.1:${req.socket.localPort}/api/spotify/callback`;

const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

function sendPage(res, status, title, text) {
  res.status(status).set({
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
    'Referrer-Policy': 'no-referrer', // 地址栏里有授权码
  }).type('html').send(`<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · Claudio</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #12062e; color: #fbf3ff;
    font: 16px/1.6 -apple-system, 'PingFang SC', 'Noto Sans SC', 'Microsoft YaHei', system-ui, sans-serif; }
  main { max-width: 26em; margin: 20px; padding: 32px 36px; text-align: center; border-radius: 20px;
    background: linear-gradient(155deg, #3a1768, #220a48 45%, #4a1458); border: 1px solid rgba(255, 214, 246, .2); }
  h1 { margin: 0 0 8px; font-size: 22px; color: ${status === 200 ? '#7fe7ff' : '#ff9d8a'}; }
  p { margin: 0; color: #d6c2ec; }
</style>
<main><h1>${esc(title)}</h1><p>${esc(text)}</p></main>
</html>`);
}

async function finishLogin(query) {
  const login = pending.get(query.state);
  pending.delete(query.state);
  if (!login || login.expires < Date.now()) throw fail(400, '这次登录已经过期，回到 Claudio 再点一次连接');
  if (query.error === 'access_denied') throw fail(400, '你取消了授权。想连接的话，回到 Claudio 再点一次', { title: '没有连接' });
  if (query.error || typeof query.code !== 'string') throw fail(400, 'Spotify 没有完成授权，回到 Claudio 再试一次');

  let tokens;
  try {
    tokens = await requestToken({
      grant_type: 'authorization_code', code: query.code, redirect_uri: login.redirectUri,
      client_id: login.clientId, code_verifier: login.verifier,
    });
  } catch (e) {
    if (e.code === 'invalid_grant') throw fail(400, '授权码已经失效，回到 Claudio 再点一次连接');
    throw e;
  }
  const me = await send(tokens.accessToken, '/me').catch(() => null); // 名字只是显示用，拿不到也算连上
  if (me?.status === 403) throw problem(me); // 这个账号什么都调不了，别假装连上了
  if (login.clientId !== config.get('spotifyClientId')) throw fail(400, 'Client ID 刚刚改过，回到 Claudio 再点一次连接');
  const name = me?.body?.display_name || me?.body?.id;
  state.setPref(PREF, { clientId: login.clientId, ...tokens, user: name ? { name } : null });
  return name;
}

// ---- 路由 ----

// /token 会交出真的 access token，所以只给本机、只给 Claudio 自己的页面：
// 看对端地址挡局域网，看 Host 挡 DNS rebinding，看 Origin / Sec-Fetch-Site 挡别的网站
const NAVIGATIONS = ['/login', '/callback'];
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  const { host = '', origin } = req.headers;
  const site = req.headers['sec-fetch-site'] ?? 'none';
  const dest = req.headers['sec-fetch-dest'] ?? 'document';
  const isPage = NAVIGATIONS.includes(req.path);
  let error;
  if (!/^(::1|(::ffff:)?127\.[\d.]+)$/.test(req.socket.remoteAddress) || !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host)) {
    error = `Spotify 只能在运行 Claudio 的电脑上用，在那台电脑上打开 http://127.0.0.1:${req.socket.localPort}`;
  } else if (isPage ? dest !== 'document' : !['same-origin', 'none'].includes(site) || (origin && origin !== `http://${host}`)) {
    // 登录和回调是整页跳转（回调就是从 Spotify 跳回来的），跨站是正常的，只是不许嵌进别的页面
    error = '拒绝：请求来自别的网站';
  }
  if (!error) return next();
  if (isPage) return sendPage(res, 403, '打不开', error);
  res.status(403).json({ error });
});

const json = fn => async (req, res) => {
  try { res.json(await fn(req)); }
  catch (e) { res.status(e.status ?? 500).json({ error: e.message }); }
};

router.get('/status', json(req => {
  const auth = getAuth();
  return {
    configured: Boolean(config.get('spotifyClientId')),
    connected: Boolean(auth),
    redirectUri: redirectUri(req),
    user: auth?.user ?? null,
  };
}));

router.get('/login', (req, res) => {
  const clientId = config.get('spotifyClientId');
  if (!clientId) return sendPage(res, 400, '还不能连接', '先在 Claudio 的 Settings 里填上 Spotify Client ID');
  for (const [k, v] of pending) if (v.expires < Date.now()) pending.delete(k);

  const verifier = randomBytes(48).toString('base64url');
  const key = randomBytes(24).toString('base64url');
  const login = { verifier, clientId, redirectUri: redirectUri(req), expires: Date.now() + LOGIN_TTL };
  pending.set(key, login);
  res.redirect(`${ACCOUNTS}/authorize?${new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: login.redirectUri,
    scope: SCOPES,
    state: key,
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  })}`);
});

router.get('/callback', async (req, res) => {
  try {
    const name = await finishLogin(req.query);
    sendPage(res, 200, '连上 Spotify 了', `${name ? `你好，${name}。` : ''}可以关掉这个页面，回到 Claudio`);
  } catch (e) {
    sendPage(res, e.status ?? 500, e.title ?? '没连上 Spotify', e.message);
  }
});

router.get('/token', json(async () => {
  const { accessToken, expiresAt } = await freshAuth();
  return { accessToken, expiresAt };
}));

router.put('/play', json(async req => {
  const { deviceId, uri, positionMs = 0 } = req.body ?? {};
  if (typeof deviceId !== 'string' || !deviceId || deviceId.length > 200) throw fail(400, 'deviceId required');
  if (typeof uri !== 'string' || !/^spotify:track:[0-9A-Za-z]{22}$/.test(uri)) throw fail(400, 'uri 必须是 spotify:track:…');
  if (!Number.isFinite(positionMs) || positionMs < 0) throw fail(400, 'positionMs 必须是不小于 0 的数字');
  await play({ deviceId, uri, positionMs });
  return { ok: true };
}));

router.post('/logout', json(() => {
  state.setPref(PREF, null);
  return { ok: true };
}));
