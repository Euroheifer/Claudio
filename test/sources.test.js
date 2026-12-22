import test from 'node:test';
import assert from 'node:assert/strict';
import { startApp, waitFor } from './helpers/app.js';
import { openPlayer } from './helpers/player.js';

const put = async (app, body) => {
  const r = await fetch(`${app.base}/api/settings`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
};

test('settings: a saved key is never sent back in full', async t => {
  const app = await startApp(t);
  const { body } = await put(app, { youtubeApiKey: 'AIza-very-secret-1234' });
  assert.deepEqual(body.settings.youtubeApiKey, { set: true, hint: '…1234' });
  assert.doesNotMatch(JSON.stringify(await app.get('/api/settings')), /very-secret/);
});

test('settings: bad input is refused and changes nothing', async t => {
  const app = await startApp(t);
  for (const bad of [{ sources: [] }, { sources: ['ncm', 'ncm'] }, { sources: ['napster'] }, { nope: 'x' }, { claudeBin: 5 }]) {
    assert.equal((await put(app, bad)).status, 400, JSON.stringify(bad));
  }
  assert.deepEqual((await app.get('/api/settings')).settings.sources, ['ncm', 'youtube', 'spotify']);
});

test('a source that is not set up says so when asked for by name', async t => {
  const app = await startApp(t);
  const r = await app.post('/api/chat', { message: '来一首 spotify: Yellow' });
  assert.equal(r.query, 'Yellow');
  assert.match(r.error, /Spotify 还没设置好/);
});

test('plays remember which source the song came from', async t => {
  const app = await startApp(t);
  await app.post('/api/plays', { id: 'youtube:abc', name: 'Song', artists: ['A'], source: 'youtube' });
  assert.equal((await app.get('/api/now')).source, 'youtube');
  assert.ok((await app.post('/api/plays', { id: 1, name: 'x', source: 'napster' })).error);
});

test('a DJ pick can name its source; the user sees the title, and why it failed', async t => {
  const app = await startApp(t);
  const player = await openPlayer(t, app);
  app.djReplies({ say: '好', play: ['spotify: Yellow - Coldplay', '网易云：晴天 - 周杰伦', 'YouTube:Clocks'] });
  await player.send('分别从三个地方找一首');
  await waitFor(() => player.queue().length === 3 && /没查成/.test(player.chat()), 'resolved queue');
  const queue = await app.get('/api/next');
  assert.deepEqual(queue.map(x => [x.query, x.status, x.source]), [
    ['Yellow - Coldplay', 'error', undefined], ['晴天 - 周杰伦', 'matched', 'ncm'], ['Clocks', 'error', undefined],
  ]);
  assert.match(player.chat(), /2 首歌没查成: Spotify 还没设置好，去 Settings 里连接/);
  assert.doesNotMatch(player.chat() + player.queueText(), /(spotify|youtube|网易云)\s*[:：]/i);
});

test('a scheduled show does not show the prefix either', async t => {
  const app = await startApp(t);
  const player = await openPlayer(t, app);
  app.djReplies({ say: '早', play: ['网易云: 晴天'] });
  await app.post('/api/scheduler/fire/morning-brief');
  await waitFor(() => /晴天/.test(player.chat()), 'the show');
  assert.doesNotMatch(player.chat(), /网易云/);
});

test('a title that merely contains a colon is searched as it is', async t => {
  const app = await startApp(t);
  const queries = ['Re: Stacks - Bon Iver', 'Best of YouTube: Vol. 1', '网易云 晴天', 'constructor: X'];
  const { items } = await app.post('/api/queue/resolve', { queries });
  assert.deepEqual(items.map(x => [x.name, x.source]), queries.map(q => [q, 'ncm']));
});

test('a source name with no title after it matches nothing', async t => {
  const app = await startApp(t);
  const { items } = await app.post('/api/queue/resolve', { queries: ['网易云:'] });
  assert.deepEqual(items, [{ query: '网易云:', status: 'no-match' }]);
});

test('the DJ is told which sources are connected right now', async t => {
  const app = await startApp(t);
  await app.post('/api/chat', { message: '你好' });
  assert.match(app.lastSystemPrompt(), /已连接：网易云；没连接：YouTube、Spotify/);
  await put(app, { youtubeApiKey: 'AIza-x' });
  await app.post('/api/chat', { message: '你好' });
  assert.match(app.lastSystemPrompt(), /已连接：网易云、YouTube；没连接：Spotify/);
});
