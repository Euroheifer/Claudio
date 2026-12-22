import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import os from 'node:os';
import { startApp } from './helpers/app.js';

const CLIENT = 'client-one';
const URI = 'spotify:track:4uLU6hMCjMI75M1A2tKUQC';
const reply = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};

// 冒充 accounts.spotify.com 和 api.spotify.com。
// 授权码和 token 都像真的一样只认自己发出去的；on[...] 可以换掉某个接口的反应
async function fakeSpotify(t) {
  const fake = {
    calls: [], secrets: [], rotate: true, expiresIn: 3600,
    codes: new Map(), access: new Set(), refresh: new Set(), on: {},
    count: what => fake.calls.filter(c => c.what === what).length,
    last: what => fake.calls.findLast(c => c.what === what),
  };
  let n = 0;
  const mint = kind => { const s = `${kind}-SECRET-${++n}`; fake.secrets.push(s); return s; };

  // 用户在授权页点了「同意」：记下 challenge，发一个授权码
  fake.approve = authorizeUrl => {
    const p = new URL(authorizeUrl).searchParams;
    const code = mint('code');
    fake.codes.set(code, { challenge: p.get('code_challenge'), redirect: p.get('redirect_uri'), client: p.get('client_id') });
    return code;
  };

  const routes = {
    'POST /api/token': ({ body }, res) => {
      const p = new URLSearchParams(body);
      if (p.get('grant_type') === 'authorization_code') {
        const c = fake.codes.get(p.get('code'));
        fake.codes.delete(p.get('code'));
        const challenge = createHash('sha256').update(p.get('code_verifier') ?? '').digest('base64url');
        if (!c || c.challenge !== challenge || c.redirect !== p.get('redirect_uri') || c.client !== p.get('client_id')) {
          return reply(res, 400, { error: 'invalid_grant' });
        }
      } else if (!fake.refresh.has(p.get('refresh_token'))) {
        return reply(res, 400, { error: 'invalid_grant', error_description: `bad ${p.get('refresh_token')}` });
      }
      const access_token = mint('access');
      fake.access.add(access_token);
      const out = { access_token, token_type: 'Bearer', expires_in: fake.expiresIn };
      if (p.get('grant_type') === 'authorization_code' || fake.rotate) {
        fake.refresh.clear();
        out.refresh_token = mint('refresh');
        fake.refresh.add(out.refresh_token);
      }
      // 慢一点，好让并发的请求真的撞在一起
      setTimeout(() => reply(res, 200, out), 50);
    },
    'GET /v1/me': (_c, res) => reply(res, 200, { id: 'u1', display_name: 'Mei <b>&"' }),
    'GET /v1/search': (_c, res) => reply(res, 200, { tracks: { items: [] } }),
    'PUT /v1/me/player/play': (_c, res) => { res.writeHead(204); res.end(); },
  };

  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const d of req) body += d;
    const url = new URL(req.url, 'http://fake');
    const what = `${req.method} ${url.pathname}`;
    const c = { what, body, query: url.searchParams, token: req.headers.authorization?.replace('Bearer ', '') };
    fake.calls.push(c);
    if (what.includes('/v1/') && !fake.access.has(c.token)) {
      return reply(res, 401, { error: { status: 401, message: `Invalid access token ${c.token}` } });
    }
    (fake.on[what] ?? routes[what] ?? ((_c, r) => reply(r, 404, {})))(c, res);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  fake.base = `http://127.0.0.1:${server.address().port}`;
  return fake;
}

const settings = (app, body) => fetch(`${app.base}/api/settings`, {
  method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

// timeout 平时用正常的长度：太短的话机器卡一下就算超时，测试会偶尔失败
async function setup(t, { login = true, timeout = 8000 } = {}) {
  const fake = await fakeSpotify(t);
  process.env.SPOTIFY_API_BASE = `${fake.base}/v1`;
  process.env.SPOTIFY_ACCOUNTS_BASE = fake.base;
  process.env.SPOTIFY_TIMEOUT_MS = String(timeout);
  delete process.env.SPOTIFY_CLIENT_ID;
  const app = await startApp(t);
  // 服务器说过的每一句话都留着，查有没有漏 token
  app.log = '';
  app.proc.stdout.on('data', d => { app.log += d; });
  app.proc.stderr.on('data', d => { app.log += d; });
  await settings(app, { spotifyClientId: CLIENT });
  if (login) assert.equal((await connect(app, fake)).status, 200);
  return { app, fake };
}

const startLogin = async app => {
  const r = await fetch(`${app.base}/api/spotify/login`, { redirect: 'manual' });
  assert.equal(r.status, 302);
  return new URL(r.headers.get('location'));
};
const callback = async (app, params) => {
  const r = await fetch(`${app.base}/api/spotify/callback?${new URLSearchParams(params)}`);
  return { status: r.status, html: await r.text() };
};
async function connect(app, fake) {
  const url = await startLogin(app);
  return callback(app, { code: fake.approve(url), state: url.searchParams.get('state') });
}
const token = async app => {
  const r = await fetch(`${app.base}/api/spotify/token`);
  return { status: r.status, ...await r.json() };
};
const play = async (app, body = {}) => {
  const r = await fetch(`${app.base}/api/spotify/play`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: 'dev 1', uri: URI, positionMs: 0, ...body }),
  });
  return { status: r.status, ...await r.json() };
};
const searchFor = (app, q) => app.post('/api/chat', { message: `来一首 spotify: ${q}` });
const connected = async app => (await app.get('/api/spotify/status')).connected;

// fetch 不让改 Host，用原始请求
function raw(app, path, { headers = {}, host = '127.0.0.1', method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    http.request({ host, port: new URL(app.base).port, path, method, headers }, async res => {
      let body = '';
      for await (const d of res) body += d;
      resolve({ status: res.statusCode, body });
    }).on('error', reject).end();
  });
}

test('login round trip: PKCE, least scopes, 127.0.0.1 redirect, then connected', async t => {
  const { app, fake } = await setup(t, { login: false });
  const port = new URL(app.base).port;
  const redirectUri = `http://127.0.0.1:${port}/api/spotify/callback`;
  assert.deepEqual(await app.get('/api/spotify/status'), { configured: true, connected: false, redirectUri, user: null });
  assert.equal((await token(app)).status, 401);

  const url = await startLogin(app);
  const p = Object.fromEntries(url.searchParams);
  assert.equal(url.pathname, '/authorize');
  assert.equal(p.client_id, CLIENT);
  assert.equal(p.response_type, 'code');
  assert.equal(p.code_challenge_method, 'S256');
  assert.equal(p.redirect_uri, redirectUri);
  assert.deepEqual(p.scope.split(' ').sort(), ['streaming', 'user-modify-playback-state',
    'user-read-email', 'user-read-playback-state', 'user-read-private']);

  const page = await callback(app, { code: fake.approve(url), state: p.state });
  assert.equal(page.status, 200);
  assert.match(page.html, /可以关掉这个页面/);
  assert.doesNotMatch(page.html, /<b>/, 'the display name is escaped');

  const s = await app.get('/api/spotify/status');
  assert.equal(s.connected, true);
  assert.equal(s.user.name, 'Mei <b>&"');
  assert.ok((await app.get('/api/settings')).ready.includes('spotify'));
  const tk = await token(app);
  assert.ok(fake.access.has(tk.accessToken));
  assert.ok(tk.expiresAt > Date.now());
});

test('the redirect address is 127.0.0.1 even when the app is open at localhost', async t => {
  const { app } = await setup(t, { login: false });
  const port = new URL(app.base).port;
  const r = await raw(app, '/api/spotify/status', { headers: { Host: `localhost:${port}` } });
  assert.equal(JSON.parse(r.body).redirectUri, `http://127.0.0.1:${port}/api/spotify/callback`);
});

test('login without a Client ID explains what to do', async t => {
  const { app } = await setup(t, { login: false });
  await settings(app, { spotifyClientId: '' });
  assert.equal((await app.get('/api/spotify/status')).configured, false);
  const r = await fetch(`${app.base}/api/spotify/login`, { redirect: 'manual' });
  assert.equal(r.status, 400);
  assert.match(await r.text(), /Client ID/);
});

test('a wrong, reused or expired state is refused before any code is exchanged', async t => {
  const { app, fake } = await setup(t, { login: false });
  const url = await startLogin(app);
  const state = url.searchParams.get('state');
  assert.equal((await callback(app, { code: fake.approve(url), state: 'forged' })).status, 400);
  assert.equal((await callback(app, { code: fake.approve(url) })).status, 400);
  assert.equal(fake.count('POST /api/token'), 0);

  assert.equal((await callback(app, { code: fake.approve(url), state })).status, 200);
  assert.equal((await callback(app, { code: fake.approve(url), state })).status, 400);
  assert.equal(fake.count('POST /api/token'), 1);

  const late = await startLogin(app);
  app.setNow(new Date(Date.now() + 11 * 60_000).toISOString());
  assert.equal((await callback(app, { code: fake.approve(late), state: late.searchParams.get('state') })).status, 400);
  assert.equal(fake.count('POST /api/token'), 1);
});

test('pressing cancel at Spotify shows a calm page and connects nothing', async t => {
  const { app } = await setup(t, { login: false });
  const url = await startLogin(app);
  const page = await callback(app, { error: 'access_denied', state: url.searchParams.get('state') });
  assert.match(page.html, /取消/);
  const odd = await callback(app, { error: '<script>x</script>', state: (await startLogin(app)).searchParams.get('state') });
  assert.equal(odd.status, 400);
  assert.doesNotMatch(odd.html, /<script>/);
  assert.equal(await connected(app), false);
});

test('an account Spotify refuses outright is not shown as connected', async t => {
  const { app, fake } = await setup(t, { login: false });
  fake.on['GET /v1/me'] = (_c, res) => reply(res, 403, 'User not registered in the Developer Dashboard');
  const page = await connect(app, fake);
  assert.equal(page.status, 403);
  assert.match(page.html, /Premium/);
  assert.equal(await connected(app), false);
});

test('tokens are refreshed shortly before expiry, once for concurrent callers, and rotation is kept', async t => {
  const { app, fake } = await setup(t);
  const first = await token(app);
  assert.equal((await token(app)).accessToken, first.accessToken);

  const at = ms => app.setNow(new Date(first.expiresAt + ms).toISOString());
  at(-30_000); // 还没到期，但快了
  const got = await Promise.all(Array.from({ length: 6 }, () => token(app)));
  assert.equal(new Set(got.map(g => g.accessToken)).size, 1);
  assert.notEqual(got[0].accessToken, first.accessToken);
  assert.equal(fake.count('POST /api/token'), 2);
  assert.equal(new URLSearchParams(fake.last('POST /api/token').body).get('client_id'), CLIENT);

  // 上一次换了新的 refresh token；这次不返回，要接着用手上的，再下一次也还能用
  fake.rotate = false;
  at(2 * 3600_000);
  assert.equal((await token(app)).status, 200);
  at(4 * 3600_000);
  assert.equal((await token(app)).status, 200);
  assert.equal(fake.count('POST /api/token'), 4);
});

test('a rejected refresh forgets the login; a temporary failure does not', async t => {
  const { app, fake } = await setup(t);
  app.setNow(new Date(Date.now() + 2 * 3600_000).toISOString());

  fake.on['POST /api/token'] = (_c, res) => reply(res, 503, 'busy');
  assert.equal((await token(app)).status, 502);
  assert.equal(await connected(app), true);
  delete fake.on['POST /api/token'];

  fake.refresh.clear();
  const r = await token(app);
  assert.equal(r.status, 401);
  assert.match(r.error, /重新连接/);
  assert.equal(await connected(app), false);
  assert.ok(!(await app.get('/api/settings')).ready.includes('spotify'));
});

test('logging out during a refresh stays logged out', async t => {
  const { app } = await setup(t);
  app.setNow(new Date(Date.now() + 2 * 3600_000).toISOString());
  const pending = token(app);
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(await app.post('/api/spotify/logout'), { ok: true });
  assert.equal((await pending).status, 401);
  assert.equal(await connected(app), false);
});

test('changing the Client ID means connecting again', async t => {
  const { app } = await setup(t);
  await settings(app, { spotifyClientId: 'client-two' });
  assert.equal(await connected(app), false);
  assert.equal((await app.get('/api/spotify/status')).user, null);
  assert.equal((await token(app)).status, 401);
});

test('search maps tracks, keeps within the limit and leaves out unplayable ones', async t => {
  const { app, fake } = await setup(t);
  const song = { uri: URI, name: 'Yellow', artists: [{ name: 'Coldplay' }, { name: 'X' }], album: { name: 'Parachutes' }, duration_ms: 269000 };
  fake.on['GET /v1/search'] = (_c, res) => reply(res, 200, { tracks: { items: [
    { ...song, uri: 'spotify:track:0000000000000000000000', is_playable: false }, null, song,
  ] } });
  const r = await searchFor(app, 'Yellow & Blue');
  assert.deepEqual(r.hits, [{
    source: 'spotify', id: URI, name: 'Yellow', artists: ['Coldplay', 'X'], album: 'Parachutes', duration: 269000,
  }]);
  const { query } = fake.last('GET /v1/search');
  assert.equal(query.get('q'), 'Yellow & Blue');
  assert.equal(query.get('type'), 'track');
  assert.ok(query.get('limit') >= 1 && query.get('limit') <= 10);
});

test('an access token Spotify no longer accepts is replaced once and the search goes through', async t => {
  const { app, fake } = await setup(t);
  fake.access.clear();
  assert.equal((await searchFor(app, 'Yellow')).error, undefined);
  assert.equal(fake.count('GET /v1/search'), 2);

  fake.on['GET /v1/search'] = (_c, res) => reply(res, 401, {});
  assert.match((await searchFor(app, 'Yellow')).error, /重新连接/);
  assert.equal(fake.count('GET /v1/search'), 4, 'does not loop');
});

test('play starts the song on the SDK device', async t => {
  const { app, fake } = await setup(t);
  assert.equal((await play(app, { positionMs: 1234.5 })).status, 200);
  const c = fake.last('PUT /v1/me/player/play');
  assert.equal(c.query.get('device_id'), 'dev 1');
  assert.deepEqual(JSON.parse(c.body), { uris: [URI], position_ms: 1234 });
});

test('play refuses bad input without calling Spotify', async t => {
  const { app, fake } = await setup(t);
  for (const bad of [{ uri: 'spotify:album:4uLU6hMCjMI75M1A2tKUQC' }, { uri: `${URI}x` }, { uri: [URI] }, { deviceId: '' },
    { deviceId: 5 }, { positionMs: -1 }, { positionMs: '5' }]) {
    assert.equal((await play(app, bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal(fake.count('PUT /v1/me/player/play'), 0);
});

test('play waits for a device that is not registered yet, and gives up with a clear message', async t => {
  const { app, fake } = await setup(t);
  const what = 'PUT /v1/me/player/play';
  const missing = (_c, res) => reply(res, 404, { error: { status: 404, message: 'Device not found' } });
  fake.on[what] = (c, res) => { if (fake.count(what) < 3) return missing(c, res); res.writeHead(204); res.end(); };
  assert.equal((await play(app)).status, 200);
  assert.equal(fake.count(what), 3);

  fake.on[what] = missing;
  const r = await play(app);
  assert.equal(r.status, 404);
  assert.match(r.error, /播放器/);
});

test('a song still waiting for its device does not replace a newer one', async t => {
  const { app, fake } = await setup(t);
  const what = 'PUT /v1/me/player/play';
  const newer = 'spotify:track:1111111111111111111111';
  fake.on[what] = (c, res) => {
    if (c.body.includes(URI)) return reply(res, 404, {});
    res.writeHead(204); res.end();
  };
  const old = play(app);
  await new Promise(r => setTimeout(r, 100));
  assert.equal((await play(app, { uri: newer })).status, 200);
  assert.equal((await old).status, 409);
  assert.ok(fake.last(what).body.includes(newer));
});

test('play failures say what is wrong', async t => {
  const { app, fake } = await setup(t);
  const err = (status, error, headers) => (_c, res) => reply(res, status, { error }, headers);
  for (const [answer, status, message] of [
    [err(403, { reason: 'PREMIUM_REQUIRED' }), 403, /^需要 Spotify Premium/],
    [err(403, { message: 'Forbidden' }), 403, /Premium.*User Management/],
    [err(429, {}, { 'Retry-After': '7' }), 429, /7 秒/],
    [err(429, {}, { 'Retry-After': '600' }), 429, /10 分钟/],
    [err(429, { reason: 'QUOTA_EXCEEDED' }), 429, /配额/],
    [err(500, {}), 502, /500/],
    [(_c, res) => res.destroy(), 502, /连不上 Spotify/],
  ]) {
    fake.on['PUT /v1/me/player/play'] = answer;
    const r = await play(app);
    assert.equal(r.status, status, r.error);
    assert.match(r.error, message);
  }
});

test('play with no answer at all is explained as a timeout', async t => {
  const { app, fake } = await setup(t, { timeout: 1000 });
  fake.on['PUT /v1/me/player/play'] = () => {};
  const r = await play(app);
  assert.equal(r.status, 504, r.error);
  assert.match(r.error, /太久没回应/);
});

test('other websites and other machines cannot reach the Spotify routes', async t => {
  const { app, fake } = await setup(t);
  const port = new URL(app.base).port;
  const get = (path, headers, host) => raw(app, `/api/spotify${path}`, { headers: { Host: `127.0.0.1:${port}`, ...headers }, host });

  for (const headers of [
    { Host: `evil.example:${port}` }, { Host: '192.168.1.5:8080' }, { Host: '127.0.0.1.evil.example' },
    { Origin: 'https://evil.example' }, { Origin: 'http://127.0.0.1:1' }, { Origin: 'null' },
    { 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' },
  ]) {
    const r = await get('/token', headers);
    assert.equal(r.status, 403, JSON.stringify(headers));
    assert.doesNotMatch(r.body, /SECRET/);
  }
  const logout = await raw(app, '/api/spotify/logout', { method: 'POST', headers: { Host: `127.0.0.1:${port}`, Origin: 'https://evil.example' } });
  assert.equal(logout.status, 403);
  assert.equal(await connected(app), true);
  assert.match((await get('/status', { Host: '192.168.1.5:8080' })).body, /运行 Claudio 的电脑/);

  // 自己的页面
  const own = { Origin: `http://localhost:${port}`, Host: `localhost:${port}`, 'Sec-Fetch-Site': 'same-origin' };
  assert.equal((await get('/token', own)).status, 200);

  // 从 Spotify 跳回来是跨站的整页跳转，要放行；嵌在别人的 iframe 里不行
  const url = await startLogin(app);
  const path = `/callback?${new URLSearchParams({ code: fake.approve(url), state: url.searchParams.get('state') })}`;
  const nav = { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate' };
  assert.equal((await get(path, { ...nav, 'Sec-Fetch-Dest': 'iframe' })).status, 403);
  assert.equal((await get(path, { ...nav, 'Sec-Fetch-Dest': 'document' })).status, 200);
});

test('a machine on the LAN cannot get the token by claiming to be localhost', async t => {
  const lan = Object.values(os.networkInterfaces()).flat().find(i => i.family === 'IPv4' && !i.internal)?.address;
  if (!lan) return t.skip('no LAN address here');
  const { app } = await setup(t);
  const r = await raw(app, '/api/spotify/token', { host: lan, headers: { Host: 'localhost' } });
  assert.equal(r.status, 403);
});

test('no token, code or verifier shows up in logs, errors, status or settings', async t => {
  const { app, fake } = await setup(t);
  const seen = [];
  const note = async p => seen.push(JSON.stringify(await p));
  await note(app.get('/api/spotify/status'));
  await note(app.get('/api/settings'));
  fake.on['PUT /v1/me/player/play'] = (c, res) => reply(res, 400, { error: { message: `bad ${c.token}` } });
  await note(play(app));
  fake.on['GET /v1/search'] = (c, res) => reply(res, 401, { error: { message: `bad ${c.token}` } });
  await note(searchFor(app, 'x'));
  fake.refresh.clear();
  app.setNow(new Date(Date.now() + 2 * 3600_000).toISOString());
  await note(token(app));
  await note(callback(app, { code: 'code-SECRET-x', state: 'nope' }));
  assert.doesNotMatch(seen.join('\n') + app.log, /SECRET/);
  assert.ok(fake.secrets.length >= 4);
});
