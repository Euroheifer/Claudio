import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { partialSay } from '../src/claude.js';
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

test('searching adds to the end of the queue, each song once', async t => {
  const app = await startApp(t);
  await app.post('/api/queue/resolve', { queries: ['A'] });
  const r = await app.post('/api/chat', { message: '搜歌 X' });
  assert.equal(r.hits[0].name, 'X');
  await app.post('/api/chat', { message: '搜歌 X' });
  await app.post('/api/chat', { message: '搜歌 nohit' });
  assert.deepEqual((await app.get('/api/next')).map(s => s.name), ['A', 'X']);
});

test('one song can be added to and removed from the queue', async t => {
  const app = await startApp(t);
  const names = async () => (await app.get('/api/next')).map(s => s.name ?? s.query);
  await app.post('/api/queue/resolve', { queries: ['A', 'nohit'] });
  assert.equal((await app.post('/api/queue/add', { query: 'B' })).song.name, 'B');
  assert.match((await app.post('/api/queue/add', { query: 'B' })).error, /已经在播放列表/);
  assert.match((await app.post('/api/queue/add', { query: 'nohit 2' })).error, /没找到「nohit 2」/);
  for (const query of [' ', 5, undefined]) assert.match((await app.post('/api/queue/add', { query })).error, /query required/);
  assert.deepEqual(await names(), ['A', 'nohit', 'B']);
  await app.post('/api/queue/remove', { id: 'nohit' });
  await app.post('/api/queue/remove', { id: (await app.get('/api/next'))[0].id });
  assert.deepEqual(await names(), ['B']);
  assert.match((await app.post('/api/queue/remove', {})).error, /not in the queue/);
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
  assert.equal((await app.post('/api/chat', { message: '搜歌 offline' })).error, '网易云: getaddrinfo ENOTFOUND music.163.com');
});

test('a NetEase refusal without a message reports its code', async t => {
  const app = await startApp(t);
  assert.equal((await app.post('/api/chat', { message: '搜歌 refused' })).error, '网易云: 网易云返回错误 -460');
});

test('claude is asked for a DJ only, without its tools, plugins and coding prompt', async t => {
  const app = await startApp(t);
  await app.post('/api/chat', { message: '你好' });
  const [args] = app.djCalls();
  for (const flag of ['--system-prompt-file', '--safe-mode', '--strict-mcp-config', '--tools=', '--no-session-persistence']) {
    assert.ok(args.includes(flag), flag);
  }
  assert.equal(fs.existsSync(args[args.indexOf('--system-prompt-file') + 1]), false, 'the prompt file is removed');
});

test('an older claude that does not know an option still answers, and is not asked again', async t => {
  const app = await startApp(t);
  app.djRefuses(['--safe-mode', '--effort']);
  assert.equal((await app.post('/api/chat', { message: '你好' })).say, '你好');
  assert.equal(app.djCalls().length, 3);
  assert.equal((await app.post('/api/chat', { message: '在吗' })).say, '你好');
  assert.equal(app.djCalls().length, 4);
  assert.equal(app.djCalls().at(-1).includes('low'), false);
  app.djRefuses(['--system-prompt-file']);
  assert.match((await app.post('/api/chat', { message: '在吗' })).error, /unknown option '--system-prompt-file'/);
});

test('partial replies: only complete characters of say are shown', () => {
  assert.equal(partialSay('{"sa'), '');
  assert.equal(partialSay('{"say": "晚上'), '晚上');
  assert.equal(partialSay('{"say":"他说\\"好\\'), '他说"好');
  assert.equal(partialSay('{"say":"a\\n\\u4f'), 'a\n');
  assert.equal(partialSay('```json\n{"say":"好了","play":["x"]}'), '好了');
});

test('the DJ picks are looked up at the same time, and stay in order', async t => {
  const app = await startApp(t);
  const queries = Array.from({ length: 12 }, (_, i) => `歌${i}`);
  const t0 = performance.now();
  const { items } = await app.post('/api/queue/resolve', { queries }); // 每首要 50 毫秒
  assert.ok(performance.now() - t0 < 400);
  assert.deepEqual(items.map(x => x.name), queries);
});

test('health tells which version is running, and how many windows are open', async t => {
  const app = await startApp(t);
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const health = await app.get('/api/health');
  assert.equal(health.version, version);
  assert.equal(health.windows, 0);
});

test('only the exe can update itself, so from source there is nothing to check', async t => {
  const app = await startApp(t);
  assert.deepEqual(await app.get('/api/update'), { phase: 'unsupported' });
});

const queued = async app => (await app.get('/api/next')).map(s => s.name);

test('a song added while the DJ list is still being looked up is kept, at the end', async t => {
  const app = await startApp(t);
  app.djReplies({ play: ['slow', 'B'] });
  await app.post('/api/chat', { message: '放点歌' });
  assert.equal((await app.post('/api/queue/add', { query: 'Mine' })).song.name, 'Mine');
  assert.deepEqual(await queued(app), ['slow', 'B', 'Mine']);
});

test('of two DJ lists being looked up at once, the later one wins', async t => {
  const app = await startApp(t);
  app.djReplies({ play: ['slow old'] });
  await app.post('/api/chat', { message: '一' });
  app.djReplies({ play: ['new'] });
  await app.post('/api/chat', { message: '二' });
  await new Promise(r => setTimeout(r, 700));
  assert.deepEqual(await queued(app), ['new']);
});

test('the same song picked twice is in the list once; songs not found all stay', async t => {
  const app = await startApp(t);
  const { items } = await app.post('/api/queue/resolve', { queries: ['A', 'nohit 1', 'A', 'nohit 2', 'B'] });
  assert.deepEqual(items.map(s => s.query), ['A', 'nohit 1', 'nohit 2', 'B']);
});

test('commands do not push the conversation out of the DJ memory', async t => {
  const app = await startApp(t);
  await app.post('/api/chat', { message: '我叫小明' });
  for (let i = 0; i < 12; i++) await app.post('/api/chat', { message: '下一首' });
  await app.post('/api/chat', { message: '我叫什么' });
  assert.match(app.lastSystemPrompt(), /用户: 我叫小明/);
  assert.doesNotMatch(app.lastSystemPrompt(), /下一首/);
});

test('broken data on the WebSocket only closes that connection', async t => {
  const app = await startApp(t);
  const ws = new WebSocket(app.wsUrl);
  await once(ws, 'open');
  ws._socket.write(Buffer.from([0xff, 0xff, 0xff, 0xff]));
  await once(ws, 'close');
  assert.equal((await app.get('/api/health')).ok, true);
  assert.equal(app.proc.exitCode, null);
});

test('a song asked for while the DJ list is being looked up stays in the list, in front', async t => {
  const app = await startApp(t);
  app.djReplies({ play: ['slow', 'B'] });
  await app.post('/api/chat', { message: '换一批' });
  await app.post('/api/chat', { message: '来一首 Y' });
  await waitFor(async () => (await queued(app)).length === 3, 'the whole list');
  assert.deepEqual(await queued(app), ['Y', 'slow', 'B']);
});

test('closing while a new list is being looked up keeps the old one', async t => {
  const app = await startApp(t);
  await app.post('/api/queue/resolve', { queries: ['A', 'B'] });
  app.djReplies({ play: ['slow'] });
  await app.post('/api/chat', { message: '换一批' });
  assert.deepEqual(await queued(app), []); // 界面上旧的已经不算数了
  app.proc.kill('SIGKILL');
  await once(app.proc, 'exit');
  const db = new DatabaseSync(path.join(app.dir, 'state.db'));
  const saved = JSON.parse(db.prepare("SELECT value FROM prefs WHERE key = 'queue'").get().value);
  db.close();
  assert.deepEqual(saved.map(s => s.name), ['A', 'B']);
});
