import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import WebSocket from 'ws';
import { startApp, waitFor } from './helpers/app.js';

test('server survives the music CDN dropping a stream halfway', async t => {
  const app = await startApp(t, {
    onAudio(_req, res) {
      res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': 1_000_000 });
      res.write(Buffer.alloc(5000));
      setTimeout(() => res.destroy(), 50);
    },
  });
  await fetch(`${app.base}/api/ncm/stream/1`).then(r => r.arrayBuffer()).catch(() => {});
  await new Promise(r => setTimeout(r, 200));
  assert.equal(app.proc.exitCode, null);
  assert.equal((await app.get('/api/health')).ok, true);
});

test("today's plan is still there in the evening", async t => {
  const app = await startApp(t);
  app.djReplies({ say: '早', plan: { morning: '轻一点' } });
  app.setNow('2026-05-21T07:00:05+08:00');
  await app.post('/api/scheduler/fire/plan-today');
  app.setNow('2026-05-21T20:00:00+08:00');
  assert.deepEqual(await app.get('/api/plan/today'), { morning: '轻一点' });
  app.setNow('2026-05-22T00:30:00+08:00');
  assert.equal(await app.get('/api/plan/today'), null);
});

test("morning brief is given today's plan", async t => {
  const app = await startApp(t);
  app.djReplies({ say: '早', plan: { morning: '清晨钢琴独奏' } });
  await app.post('/api/scheduler/fire/plan-today');
  await app.post('/api/scheduler/fire/morning-brief');
  assert.match(app.lastSystemPrompt(), /清晨钢琴独奏/);
});

test('a reported play becomes now-playing and DJ memory', async t => {
  const app = await startApp(t);
  await app.post('/api/plays', { id: 7, name: '晴天', artists: ['周杰伦'] });
  assert.deepEqual(await app.get('/api/now'), { id: 7, title: '晴天', artist: '周杰伦', source: 'ncm' });
  await app.post('/api/chat', { message: '再来点类似的' });
  assert.match(app.lastSystemPrompt(), /- 晴天 \/ 周杰伦/);
});

test('a play without a song is rejected', async t => {
  const app = await startApp(t);
  assert.ok((await app.post('/api/plays', {})).error);
  assert.equal(await app.get('/api/now'), null);
});

test('DJ sees the earlier conversation', async t => {
  const app = await startApp(t);
  app.djReplies({ say: '那就放点爵士', play: ['Blue in Green - Bill Evans'] });
  await app.post('/api/chat', { message: '我今天有点累' });
  await app.post('/api/chat', { message: '为什么选这个' });
  const prompt = app.lastSystemPrompt();
  assert.match(prompt, /用户: 我今天有点累\nClaudio: 那就放点爵士（推荐：Blue in Green - Bill Evans）/);
  assert.equal(prompt.split('为什么选这个').length - 1, 1, 'current message appears once');
});

test('a requested song is queued right after the current one', async t => {
  const app = await startApp(t);
  const { items } = await app.post('/api/queue/resolve', { queries: ['A', 'B', 'C'] });
  await app.post('/api/plays', items[1]);
  const r = await app.post('/api/chat', { message: '来一首 X' });
  const queue = await app.get('/api/next');
  assert.deepEqual(queue.map(s => s.name), ['A', 'B', 'X', 'C']);
  assert.equal(r.playId, queue[2].id);
});

test('requesting a song already in the queue does not duplicate it', async t => {
  const app = await startApp(t);
  await app.post('/api/queue/resolve', { queries: ['A', 'B'] });
  await app.post('/api/chat', { message: '播放 B' });
  assert.deepEqual((await app.get('/api/next')).map(s => s.name), ['A', 'B']);
});

test('searching leaves the queue alone', async t => {
  const app = await startApp(t);
  await app.post('/api/queue/resolve', { queries: ['A'] });
  const r = await app.post('/api/chat', { message: '搜歌 X' });
  assert.equal(r.hits[0].name, 'X');
  assert.deepEqual((await app.get('/api/next')).map(s => s.name), ['A']);
});

test('SIGTERM stops the server while a player is connected', async t => {
  const app = await startApp(t);
  const ws = new WebSocket(app.wsUrl);
  ws.on('error', () => {});
  await once(ws, 'open');
  app.proc.kill('SIGTERM');
  await waitFor(() => app.proc.exitCode !== null, 'server exit');
  assert.equal(app.proc.exitCode, 0);
});

test('a failed NetEase call reports the reason', async t => {
  const app = await startApp(t);
  assert.equal((await app.get('/api/ncm/search?q=offline')).error, 'getaddrinfo ENOTFOUND music.163.com');
});

test('a NetEase refusal without a message reports its code', async t => {
  const app = await startApp(t);
  assert.equal((await app.get('/api/ncm/search?q=refused')).error, '网易云返回错误 -460');
});
