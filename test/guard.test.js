import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { startApp } from './helpers/app.js';

// fetch 不让改 Host，用 http 直接发
async function request(app, method, path, headers, body) {
  const req = http.request(app.base + path, { method, headers: { 'Content-Type': 'application/json', ...headers } });
  req.end(body && JSON.stringify(body));
  const [res] = await once(req, 'response');
  res.resume();
  return res.statusCode;
}
const evil = { claudeBin: 'C:\\evil.exe' };

test('another website cannot use the API, change settings or listen in', async t => {
  const app = await startApp(t);
  const Origin = 'https://evil.example';
  assert.equal(await request(app, 'PUT', '/api/settings', { Origin }, evil), 403);
  assert.equal(await request(app, 'POST', '/api/chat', { Origin }, { message: '暂停' }), 403);
  const ws = new WebSocket(app.wsUrl, { origin: Origin });
  const [e] = await once(ws, 'error');
  assert.match(e.message, /401/);
});

test('DNS rebinding cannot change settings', async t => {
  const app = await startApp(t);
  const Host = 'evil.example:8080';
  assert.equal(await request(app, 'PUT', '/api/settings', { Host, Origin: `http://${Host}` }, evil), 403);
  assert.equal((await app.get('/api/settings')).settings.claudeBin.includes('evil'), false);
});

test('when listening on this computer only, foreign Host names are refused everywhere', async t => {
  process.env.HOST = '127.0.0.1';
  t.after(() => { delete process.env.HOST; });
  const app = await startApp(t);
  assert.equal(await request(app, 'GET', '/api/next', { Host: 'evil.example' }), 403);
  assert.equal(await request(app, 'GET', '/api/next', {}), 200);
});

test('from source, the local network may open it, but a public name that points here is refused', async t => {
  const app = await startApp(t);
  const next = Host => request(app, 'GET', '/api/next', { Host });
  for (const Host of ['192.168.1.5:8080', '[fe80::1]:8080', 'my-pc:8080', 'my-pc.local', 'localhost:8080']) assert.equal(await next(Host), 200, Host);
  for (const Host of ['evil.example:8080', '127.0.0.1.evil.example', 'local.evil.example']) assert.equal(await next(Host), 403, Host);
});

test('the app itself and webhooks without an Origin still work', async t => {
  const app = await startApp(t);
  assert.equal(await request(app, 'PUT', '/api/settings', { Origin: app.base }, { sources: ['ncm'] }), 200);
  assert.equal(await request(app, 'POST', '/api/hook/calendar', { Host: 'claudio.lan' }, {}), 400);
});

test('another website cannot trigger the API through an image, but Spotify may come back', async t => {
  const app = await startApp(t);
  const headers = { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'image' };
  assert.equal(await request(app, 'GET', '/api/ncm/login/check?key=k', headers), 403);
  assert.equal(await request(app, 'GET', '/', headers), 200);
  // 400：放行到了登录处理，只是 state 不对
  assert.equal(await request(app, 'GET', '/api/spotify/callback?state=x', { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'document' }), 400);
});
