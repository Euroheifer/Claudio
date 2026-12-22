import test from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from './helpers/app.js';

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
