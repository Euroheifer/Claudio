import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startApp, waitFor } from './helpers/app.js';
import { openPlayer } from './helpers/player.js';

async function playingQueue(t, queries = ['A', 'B', 'C'], opts = {}) {
  const app = await startApp(t, opts);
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

const ABC = ['A', 'B', 'C'];
const VOICE = { voice: true };

test('hourly talk without picks resumes the song where it was, then carries on', async t => {
  const { app, player } = await playingQueue(t, ABC, VOICE);
  await player.send('下一首');
  await player.nowPlaying('B');
  player.audio.currentTime = 42;
  await app.post('/api/scheduler/fire/mood-check');
  await player.speaking();
  player.finishTrack();
  await player.nowPlaying('B');
  assert.equal(player.audio.currentTime, 42);
  player.finishTrack();
  await player.nowPlaying('C');
});

test('a song resumed after talk is not remembered twice', async t => {
  const { app, player } = await playingQueue(t, ABC, VOICE);
  await player.send('你好');
  await player.speaking();
  player.finishTrack();
  await player.nowPlaying('A');
  await player.send('下一首');
  await waitFor(async () => (await app.get('/api/now'))?.title === 'B', 'now playing B');
  await app.post('/api/chat', { message: '聊聊' });
  assert.deepEqual(app.lastSystemPrompt().match(/^- .* \/ Tester$/gm), ['- B / Tester', '- A / Tester']);
});

test('talk leaves a paused song paused, and 继续 picks it up', async t => {
  const { player } = await playingQueue(t, ABC, VOICE);
  player.audio.currentTime = 42;
  await player.send('暂停');
  await player.send('你好');
  await player.speaking();
  player.finishTrack();
  assert.equal(player.audio.paused, true);
  await player.send('继续');
  await player.nowPlaying('A');
  assert.equal(player.audio.currentTime, 42);
});

test('talk with nothing playing does not start the old queue', async t => {
  const app = await startApp(t, VOICE);
  await app.post('/api/queue/resolve', { queries: ABC });
  const player = await openPlayer(t, app);
  await waitFor(() => player.queue().length === 3, 'queue');
  await player.send('你好');
  await player.speaking();
  player.finishTrack();
  assert.equal(player.audio.paused, true);
  player.click('#btn-play');
  await player.nowPlaying('A');
});

test('下一首 during talk skips from the interrupted song', async t => {
  const { player } = await playingQueue(t, ABC, VOICE);
  await player.send('下一首');
  await player.nowPlaying('B');
  await player.send('你好');
  await player.speaking();
  await player.send('下一首');
  await player.nowPlaying('C');
});

test('talk with picks moves on to the new songs', async t => {
  const { app, player } = await playingQueue(t, ABC, VOICE);
  app.djReplies({ say: '换一批', play: ['P', 'Q'] });
  await player.send('换点别的');
  await player.speaking();
  player.finishTrack();
  await player.nowPlaying('P');
});

test('an unplayable song is skipped, with a note', async t => {
  const { player } = await playingQueue(t, ['A', 'locked', 'C']);
  player.finishTrack();
  await player.nowPlaying('C');
  assert.match(player.chat(), /跳过「locked」/);
  assert.doesNotMatch(player.chat(), /play failed/);
});

test('an unplayable song is not remembered as played', async t => {
  const { app, player } = await playingQueue(t, ['A', 'locked', 'C']);
  player.finishTrack();
  await player.nowPlaying('C');
  await waitFor(async () => (await app.get('/api/now'))?.title === 'C', 'now playing C');
  await app.post('/api/chat', { message: '聊聊' });
  assert.deepEqual(app.lastSystemPrompt().match(/^- .* \/ Tester$/gm), ['- C / Tester', '- A / Tester']);
});

test('when the rest of the queue is unplayable the player stops, and ▶ starts over', async t => {
  const { player } = await playingQueue(t, ['A', 'locked 1', 'locked 2']);
  player.finishTrack();
  await waitFor(() => /跳过「locked 2」/.test(player.chat()), 'both skipped');
  assert.equal(player.audio.paused, true);
  assert.equal(player.state(), 'IDLE');
  player.click('#btn-play');
  await player.nowPlaying('A');
});

test('上一首 skips backwards over an unplayable song', async t => {
  const { player } = await playingQueue(t, ['A', 'locked', 'C']);
  await player.send('下一首');
  await player.nowPlaying('C');
  await player.send('上一首');
  await player.nowPlaying('A');
});

test('上一首 onto an unplayable first song comes back', async t => {
  const app = await startApp(t);
  await app.post('/api/queue/resolve', { queries: ['locked', 'B'] });
  const player = await openPlayer(t, app);
  await waitFor(() => player.queue().length === 2, 'queue');
  player.click('#btn-play');
  await player.nowPlaying('B');
  await player.send('上一首');
  await player.nowPlaying('B');
});

test('a song failing while paused does not start the next one', async t => {
  const { player } = await playingQueue(t);
  await player.send('暂停');
  player.failLoading();
  assert.equal(player.audio.paused, true);
  await player.send('继续');
  await player.nowPlaying('B');
});

test('speech that fails to load still gives the music back', async t => {
  const { player } = await playingQueue(t, ABC, VOICE);
  await player.send('你好');
  await player.speaking();
  player.failLoading();
  await player.nowPlaying('A');
});

test('搜歌 says why when NetEase cannot be reached', async t => {
  const { player } = await playingQueue(t);
  await player.send('搜歌 offline');
  assert.match(player.chat(), /搜索失败: 网易云: getaddrinfo ENOTFOUND music\.163\.com/);
  assert.doesNotMatch(player.chat(), /没找到/);
  await player.nowPlaying('A');
});

test('DJ picks that could not be looked up are not called unmatched', async t => {
  const app = await startApp(t);
  const player = await openPlayer(t, app);
  app.djReplies({ say: '来点歌', play: ['offline', 'nohit', 'P'] });
  await player.send('放点音乐');
  await player.nowPlaying('P');
  assert.equal(player.queueText().match(/搜索失败/g)?.length, 1);
  assert.equal(player.queueText().match(/未匹配/g)?.length, 1);
  assert.match(player.chat(), /1 首歌没查成: 网易云: getaddrinfo ENOTFOUND music\.163\.com/);
});

test('a QR code that cannot be created says why', async t => {
  const app = await startApp(t, { qrDown: true });
  const player = await openPlayer(t, app);
  player.click('[data-view="settings"].tab');
  await waitFor(() => player.visibleText('#ncm-state') === '未登录', 'login state');
  player.click('#ncm-login-btn');
  await waitFor(() => /获取二维码失败: getaddrinfo ENOTFOUND/.test(player.visibleText('#ncm-state')), 'visible reason');
  assert.equal(player.visibleText('#ncm-qr-status'), '');
});

test('losing NetEase while waiting for the scan says why', async t => {
  const app = await startApp(t);
  const player = await openPlayer(t, app);
  player.click('#ncm-login-btn');
  await waitFor(() => /查询失败: getaddrinfo ENOTFOUND/.test(player.visibleText('#ncm-qr-status')), 'visible reason');
});
