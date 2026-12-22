import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startApp, waitFor } from './helpers/app.js';
import { openPlayer } from './helpers/player.js';

async function playingQueue(t, queries = ['A', 'B', 'C']) {
  const app = await startApp(t);
  await app.post('/api/queue/resolve', { queries });
  const player = await openPlayer(t, app);
  await waitFor(() => player.queue().length === queries.length, 'queue');
  player.click('#queue li');
  await player.nowPlaying('A');
  return { app, player };
}

test('暂停 pauses and 继续 resumes', async t => {
  const { player } = await playingQueue(t);
  await player.send('暂停');
  assert.equal(player.audio.paused, true);
  await player.send('继续');
  assert.equal(player.audio.paused, false);
  assert.match(player.title(), /^A/);
});

test('下一首 moves exactly one song, every time', async t => {
  const { player } = await playingQueue(t);
  await player.send('下一首');
  await player.nowPlaying('B');
  await player.send('下一首');
  await player.nowPlaying('C');
  await player.send('上一首');
  await player.nowPlaying('B');
});

test('commands also reach other open players', async t => {
  const { app, player } = await playingQueue(t);
  await app.post('/api/chat', { message: '下一首' });
  await player.nowPlaying('B');
  await app.post('/api/chat', { message: '下一首' });
  await player.nowPlaying('C');
});

test('静音 mutes, and again unmutes', async t => {
  const { player } = await playingQueue(t);
  await player.send('静音');
  assert.equal(player.audio.muted, true);
  await player.send('静音');
  assert.equal(player.audio.muted, false);
});

test('来一首 plays the song, then carries on with the queue', async t => {
  const { player } = await playingQueue(t);
  await player.send('来一首 X');
  await player.nowPlaying('X');
  assert.deepEqual(player.queue(), ['A', 'X', 'B', 'C']);
  player.finishTrack();
  await player.nowPlaying('B');
});

test('来一首 with no match says so and keeps playing', async t => {
  const { player } = await playingQueue(t);
  await player.send('来一首 nohit');
  assert.match(player.chat(), /没找到/);
  await player.nowPlaying('A');
});

test('搜歌 lists what it found without interrupting', async t => {
  const { player } = await playingQueue(t);
  await player.send('搜歌 X');
  assert.match(player.chat(), /X - Tester/);
  await player.nowPlaying('A');
});

test('songs played in the player are remembered once each', async t => {
  const { app, player } = await playingQueue(t);
  await player.send('暂停');
  await player.send('继续');
  await player.send('下一首');
  await waitFor(async () => (await app.get('/api/now'))?.title === 'B', 'now playing B');
  await app.post('/api/chat', { message: '聊聊' });
  const plays = app.lastSystemPrompt().match(/^- .* \/ Tester$/gm);
  assert.deepEqual(plays, ['- B / Tester', '- A / Tester']);
});

test('without a voice engine the DJ picks start on their own', async t => {
  const app = await startApp(t);
  const player = await openPlayer(t, app);
  app.djReplies({ say: '来点歌', play: ['P', 'Q'] });
  await player.send('放点音乐');
  await player.nowPlaying('P');
});

test('without a voice engine, talk without picks does not touch the music', async t => {
  const { app, player } = await playingQueue(t);
  await player.send('下一首');
  app.djReplies({ say: '只是聊聊' });
  await player.send('你好');
  await new Promise(r => setTimeout(r, 200));
  await player.nowPlaying('B');
});
