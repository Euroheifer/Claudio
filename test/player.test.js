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

test('搜歌 adds what it found to the end of the queue without interrupting', async t => {
  const { player } = await playingQueue(t);
  await player.send('搜歌 X');
  assert.match(player.chat(), /X - Tester[\s\S]*已加到播放列表末尾/);
  assert.deepEqual(player.queue(), ['A', 'B', 'C', 'X']);
  await player.nowPlaying('A');
  for (const next of ['B', 'C', 'X']) {
    player.finishTrack();
    await player.nowPlaying(next);
  }
});

test('stray text that another script leaves at the bottom of the page is removed', async t => {
  const { player: { document } } = await playingQueue(t, ['A']);
  document.body.append('null');
  await waitFor(() => !/null/.test(document.body.lastChild.textContent), 'the stray text to go');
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

test('DJ picks start on their own', async t => {
  const app = await startApp(t);
  const player = await openPlayer(t, app);
  app.djReplies({ say: '来点歌', play: ['P', 'Q'] });
  await player.send('放点音乐');
  await player.nowPlaying('P');
});

test('talking to the DJ never touches the music, and nothing is read aloud', async t => {
  const { app, player } = await playingQueue(t);
  await player.send('下一首');
  await player.nowPlaying('B');
  player.audio.currentTime = 42;
  app.djReplies({ say: '只是聊聊' });
  await player.send('你好');
  await app.post('/api/scheduler/fire/mood-check');
  await waitFor(() => player.chat().match(/只是聊聊/g)?.length === 2, 'both replies');
  await player.nowPlaying('B');
  assert.equal(player.audio.currentTime, 42);
  await player.send('暂停');
  await player.send('在吗');
  assert.equal(player.audio.paused, true);
  assert.equal(player.requests.some(r => /say|tts/.test(r.path)), false);
});

test('talk with nothing playing does not start the old queue', async t => {
  const app = await startApp(t);
  await app.post('/api/queue/resolve', { queries: ['A', 'B'] });
  const player = await openPlayer(t, app);
  await waitFor(() => player.queue().length === 2, 'queue');
  await player.send('你好');
  assert.equal(player.audio.paused, true);
  player.click('#btn-play');
  await player.nowPlaying('A');
});

test('talk with picks moves on to the new songs', async t => {
  const { app, player } = await playingQueue(t);
  app.djReplies({ say: '换一批', play: ['P', 'Q'] });
  await player.send('换点别的');
  await player.nowPlaying('P');
});

test('the reply shows up while the DJ is still writing, in one bubble', async t => {
  const app = await startApp(t);
  const player = await openPlayer(t, app);
  const bubbles = () => [...player.document.querySelectorAll('.msg.dj')];
  app.djReplies({ say: '雨天就听点慢的，不着急，先从这一首开始吧' });
  app.holdDj(true);
  const sent = player.send('下雨了');
  await waitFor(() => bubbles()[0]?.textContent.startsWith('雨天'), 'the first words');
  assert.ok(bubbles()[0].classList.contains('is-writing'));
  assert.doesNotMatch(bubbles()[0].textContent, /开始吧/);
  app.holdDj(false);
  await sent;
  assert.equal(bubbles().length, 1);
  assert.match(bubbles()[0].textContent, /雨天就听点慢的，不着急，先从这一首开始吧/);
  assert.equal(player.document.querySelector('.is-writing'), null);
});

test('when the DJ fails, the half-written bubble goes away and the reason is shown', async t => {
  const app = await startApp(t);
  const player = await openPlayer(t, app);
  app.djFails('Not logged in · Please run /login');
  await player.send('你好');
  await waitFor(() => !player.document.querySelector('.is-writing'), 'no bubble left');
  assert.match(player.chat(), /还没登录/);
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

const remove = (player, n) => player.document.querySelectorAll('#queue .del')[n].click();
const queueIs = (player, names) => waitFor(() => player.queue().join() === names.join(), `queue ${names}, not ${player.queue()}`);

test('a song typed into the queue card goes to the end; deleting another one does not interrupt', async t => {
  const { player } = await playingQueue(t);
  const form = player.document.querySelector('#queue-add');
  const add = text => {
    form.elements[0].value = text;
    form.dispatchEvent(new player.window.Event('submit', { cancelable: true }));
  };
  add('X');
  await queueIs(player, ['A', 'B', 'C', 'X']);
  await waitFor(() => form.elements[0].value === '', 'the box to be cleared');
  add('nohit');
  await waitFor(() => /没找到「nohit」/.test(player.chat()), 'the reason');
  assert.equal(form.elements[0].value, 'nohit'); // 留着，改两个字再试
  remove(player, 1);
  await queueIs(player, ['A', 'C', 'X']);
  await player.nowPlaying('A');
  player.finishTrack();
  await player.nowPlaying('C');
});

test('deleting the song that plays goes on with the one after it, and stops after the last', async t => {
  const { player } = await playingQueue(t);
  remove(player, 0);
  await player.nowPlaying('B');
  assert.deepEqual(player.queue(), ['B', 'C']);
  await player.send('暂停');
  remove(player, 0);
  await waitFor(() => player.title().startsWith('C'), 'C to be loaded');
  assert.deepEqual([player.state(), player.sounding()], ['PAUSED', []]);
  remove(player, 0);
  await waitFor(() => player.state() === 'IDLE', 'the player to stop');
  assert.deepEqual(player.queue(), []);
});

test('the hourly check only adds songs at the end: no interruption, no sound while paused', async t => {
  const { app, player } = await playingQueue(t);
  app.djReplies({ say: '换点慢的', play: ['X', 'A'] });
  await app.post('/api/scheduler/fire/mood-check');
  await queueIs(player, ['A', 'B', 'C', 'X']);
  assert.ok(player.title().startsWith('A'));
  await player.send('暂停');
  app.djReplies({ say: '再来一首', play: ['Y'] });
  await app.post('/api/scheduler/fire/mood-check');
  await queueIs(player, ['A', 'B', 'C', 'X', 'Y']);
  assert.deepEqual([player.state(), player.sounding()], ['PAUSED', []]);
  assert.match(player.chat(), /会加到播放列表末尾/);
});

test('a NetEase song that never answers is skipped', async t => {
  let first = true;
  const app = await startApp(t, { onAudio(_req, res) { if (first) first = false; else res.end('audio'); } });
  await app.post('/api/queue/resolve', { queries: ['A', 'B'] });
  const player = await openPlayer(t, app);
  await waitFor(() => player.queue().length === 2, 'queue');
  const { setTimeout: real } = player.window;
  player.window.setTimeout = (fn, ms) => real(fn, ms >= 20_000 ? 300 : ms); // 不真的等 20 秒
  player.click('#queue li');
  await player.nowPlaying('B');
  assert.match(player.chat(), /跳过「A」：网易云太久没有回应/);
  await new Promise(r => setTimeout(r, 400)); // 正常放着的歌不会被计时器打断
  await player.nowPlaying('B');
});

test('asking the DJ to add a song keeps the list and the song that plays', async t => {
  const { app, player } = await playingQueue(t);
  app.djReplies({ say: 'juliet 加进来了', play: ['juliet', 'nohit', 'offline'], add: true });
  await player.send('把 juliet 也加入列表');
  await queueIs(player, ['A', 'B', 'C', 'juliet', 'nohit', 'offline']);
  await player.nowPlaying('A');
  assert.match(player.chat(), /1 首歌没查成: 网易云: getaddrinfo/); // 没加成要说
  app.djReplies({ say: '再加一首', play: ['X'], add: true });
  await player.send('再加一首 X');
  await queueIs(player, ['A', 'B', 'C', 'juliet', 'nohit', 'offline', 'X']);
  assert.equal(player.chat().match(/没查成/g).length, 1); // 之前没查成的不再说一遍
});

test('the morning shows leave an existing list alone, and open with music when it is empty', async t => {
  const { app, player } = await playingQueue(t);
  await player.send('暂停');
  app.djReplies({ say: '早', play: ['M'] });
  await app.post('/api/scheduler/fire/morning-brief');
  await queueIs(player, ['A', 'B', 'C', 'M']);
  assert.deepEqual([player.state(), player.sounding()], ['PAUSED', []]);
  await app.post('/api/queue/resolve', { queries: [] });
  await queueIs(player, []);
  await app.post('/api/scheduler/fire/plan-today');
  await player.nowPlaying('M');
});

test('a NetEase song that runs dry halfway is skipped', async t => {
  const { player } = await playingQueue(t);
  const { setTimeout: real } = player.window;
  player.window.setTimeout = (fn, ms) => real(fn, ms >= 20_000 ? 200 : ms);
  player.audio.dispatchEvent(new player.window.Event('waiting'));
  await player.nowPlaying('B');
  assert.match(player.chat(), /跳过「A」：网易云太久没有回应/);
  player.audio.dispatchEvent(new player.window.Event('waiting'));
  player.audio.dispatchEvent(new player.window.Event('playing')); // 数据又来了
  await new Promise(r => setTimeout(r, 300));
  await player.nowPlaying('B');
});
