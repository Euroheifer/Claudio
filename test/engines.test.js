// YouTube / Spotify 播放和设置页：真的 app.js + engines.js，SDK 换成 helpers/player.js 里的假货
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { startApp, waitFor } from './helpers/app.js';
import { openPlayer } from './helpers/player.js';

const track = (source, id, name) => ({ query: name, source, id, name, artists: ['Tester'], album: null, duration: 200_000, status: 'matched' });
const N = (n, name = `N${n}`) => track('ncm', n, name);
const Y = (n, name = `Y${n}`) => track('youtube', `youtube:vid${n}`, name);
const S = (n, name = `S${n}`) => track('spotify', `spotify:track:${n}`, name);

const YT_API = 'https://www.youtube.com/iframe_api';
const SPOTIFY_SDK = 'https://sdk.scdn.co/spotify-player.js';
const settle = (ms = 60) => new Promise(r => setTimeout(r, ms));

async function open(t, queue, { api, sdk, ...opts } = {}) {
  const app = await startApp(t, opts);
  let page;
  const player = await openPlayer(t, app, {
    next: queue, sdk,
    api: {
      'GET /api/spotify/token': () => ({ body: { accessToken: 'tok', expiresAt: Date.now() + 3600_000 } }),
      'PUT /api/spotify/play': body => {
        const ctl = page.window.__spotify;
        ctl.puts.push(body);
        ctl.play(body);
        return { body: { ok: true } };
      },
      ...api,
    },
  });
  page = player;
  await waitFor(() => player.queue().length === queue.length, 'queue');
  Object.assign(player, {
    app,
    pick: i => player.document.querySelectorAll('#queue li')[i].click(),
    plays: () => player.requests.filter(r => r.path === '/api/plays').map(r => r.body),
    puts: () => Array.from(player.spotify.puts, x => x.uri),
    // 正在放 name，而且只有 source 在响
    on: (source, name) => waitFor(
      () => player.title().startsWith(name) && player.state() === 'PLAYING' && String(player.sounding()) === source,
      `${name} on ${source}`,
    ).catch(e => { throw new Error(`${e.message} (title ${player.title()}, ${player.state()}, sounding ${player.sounding()}, chat ${player.chat()})`); }),
  });
  return player;
}

const count = (text, re) => text.match(re)?.length ?? 0;

test('a YouTube song plays in a visible player, links to the original, and is reported once', async t => {
  const p = await open(t, [Y(1), Y(2)]);
  assert.equal(p.requests.some(r => r.path === YT_API), false, 'script is only loaded when needed');
  p.pick(0);
  await p.on('youtube', 'Y1');
  assert.ok(p.document.querySelector('#screen iframe'));
  assert.ok(p.document.body.classList.contains('has-video'));
  assert.equal(p.document.querySelector('#now-link').href, 'https://www.youtube.com/watch?v=vid1');
  await p.send('暂停');
  await p.send('继续');
  await p.on('youtube', 'Y1');
  p.yt.set(0);
  await p.on('youtube', 'Y2');
  assert.deepEqual(p.plays().map(x => [x.id, x.source]), [['youtube:vid1', 'youtube'], ['youtube:vid2', 'youtube']]);
  assert.equal(p.window.__yt.players.length, 1, 'one player is reused');
});

test('moving between sources never leaves two of them sounding', async t => {
  const p = await open(t, [N(1), Y(1), S(1), N(2), S(2), Y(2)]);
  p.pick(0);
  await p.on('audio', 'N1');
  for (const [source, name] of [['youtube', 'Y1'], ['spotify', 'S1'], ['audio', 'N2'], ['spotify', 'S2'], ['youtube', 'Y2']]) {
    p.click('#btn-next');
    await p.on(source, name);
    await settle();
    assert.deepEqual(p.sounding(), [source]);
  }
  p.click('#btn-stop');
  await waitFor(() => p.sounding().length === 0, 'silence');
  assert.equal(p.state(), 'IDLE');
  p.click('#btn-play');
  await p.on('youtube', 'Y2');
});

test('skipping quickly through the sources ends on the last one only', async t => {
  const p = await open(t, [Y(1), S(1), Y(2), S(2), N(1)]);
  p.pick(0);
  for (let i = 0; i < 4; i++) p.click('#btn-next');
  await p.on('audio', 'N1');
  await settle(200);
  assert.deepEqual(p.sounding(), ['audio']);
  assert.deepEqual(p.plays().map(x => x.name), ['N1']);
});

test('a video that may not be embedded is skipped with the reason', async t => {
  const p = await open(t, [N(1), Y(1), Y(2)]);
  p.pick(2);
  await p.on('youtube', 'Y2');
  p.window.__yt.bad.vid1 = 150;
  p.pick(1);
  await p.on('youtube', 'Y2');
  assert.match(p.chat(), /跳过「Y1」：作者不允许站外播放/);
  assert.doesNotMatch(p.chat(), /VIP/);
  assert.deepEqual(p.plays().map(x => x.name), ['Y2', 'Y2']);
});

test('a late error or end from the previous video does not touch the new one', async t => {
  const p = await open(t, [Y(1), Y(2), Y(3)]);
  p.pick(0);
  await p.on('youtube', 'Y1');
  p.yt.set(0);
  p.yt.error(150);
  p.click('#btn-next');
  await p.on('youtube', 'Y2');
  await settle(1700); // 疑似旧错误会等 1.5 秒再下结论
  await p.on('youtube', 'Y2');
  assert.doesNotMatch(p.chat(), /跳过/);
});

test('YouTube that cannot be loaded is explained once, and tried again on request', async t => {
  const sdk = { [YT_API]: false };
  const p = await open(t, [Y(1), Y(2), Y(3), N(1)], { sdk });
  p.pick(0);
  await p.on('audio', 'N1');
  assert.equal(count(p.chat(), /YouTube 播放器加载不了/g), 1);
  delete sdk[YT_API];
  p.pick(1);
  await p.on('youtube', 'Y2');
});

test('pausing while YouTube is still loading keeps it silent', async t => {
  const p = await open(t, [Y(1)]);
  p.pick(0);
  assert.equal(p.state(), 'LOADING');
  p.click('#btn-play');
  await settle(150);
  assert.deepEqual(p.sounding(), []);
  assert.equal(p.state(), 'PAUSED');
  assert.deepEqual(p.plays(), []);
  p.click('#btn-play');
  await p.on('youtube', 'Y1');
  // 播放器已经在了，但视频还没开始
  p.pick(0);
  p.click('#btn-play');
  await settle(150);
  assert.deepEqual(p.sounding(), []);
  assert.equal(p.state(), 'PAUSED');
});

test('pausing inside the YouTube picture is a pause like any other', async t => {
  const p = await open(t, [Y(1), Y(2)]);
  p.pick(0);
  await p.on('youtube', 'Y1');
  p.yt.set(2);
  await waitFor(() => p.state() === 'PAUSED', 'paused');
  assert.equal(p.document.querySelector('#btn-play').getAttribute('aria-label'), '播放');
  p.yt.set(1);
  await p.on('youtube', 'Y1');
});

test('talk over a YouTube song pauses it and gives it back in place', async t => {
  const p = await open(t, [Y(1), N(1)], { voice: true });
  p.pick(0);
  await p.on('youtube', 'Y1');
  p.yt.pos = 42;
  await p.send('你好');
  await p.speaking();
  await waitFor(() => String(p.sounding()) === 'audio', 'only the DJ');
  p.yt.set(1); // 说话时又去点了画面
  await waitFor(() => String(p.sounding()) === 'audio', 'only the DJ again');
  p.finishTrack();
  await p.on('youtube', 'Y1');
  assert.equal(p.yt.pos, 42);
  assert.equal(p.yt.commands.some(c => c.startsWith('load')), false, 'not reloaded');
  assert.equal(p.plays().length, 1);
});

test('talk over a Spotify song pauses it and gives it back at its position', async t => {
  const p = await open(t, [S(1), N(1)], { voice: true });
  p.pick(0);
  await p.on('spotify', 'S1');
  p.spotify.player.put({ ...p.spotify.player.state, position: 42_000 });
  await settle();
  await p.send('你好');
  await p.speaking();
  await waitFor(() => String(p.sounding()) === 'audio', 'only the DJ');
  p.finishTrack();
  await p.on('spotify', 'S1');
  assert.ok(p.spotify.player.state.position >= 42_000);
  assert.deepEqual(p.puts(), ['spotify:track:1'], 'resumed, not started again');
  assert.equal(p.plays().length, 1);
});

test('talk over a song from one source can lead to a song from another', async t => {
  const p = await open(t, [S(1), Y(1)], { voice: true });
  p.pick(0);
  await p.on('spotify', 'S1');
  await p.send('你好');
  await p.speaking();
  p.click('#btn-next');
  await p.on('youtube', 'Y1');
  await settle();
  assert.deepEqual(p.sounding(), ['youtube']);
});

test('the end of a Spotify song moves on exactly once', async t => {
  const p = await open(t, [S(1), S(2), S(3), N(1)]);
  p.pick(0);
  await p.on('spotify', 'S1');
  p.spotify.player.finish(); // 三个一样的状态
  await p.on('spotify', 'S2');
  await settle(150);
  await p.on('spotify', 'S2');
  assert.deepEqual(p.puts(), ['spotify:track:1', 'spotify:track:2']);
  p.click('#btn-next');
  await p.on('spotify', 'S3');
  p.spotify.player.finish();
  await p.on('audio', 'N1');
  assert.deepEqual(p.plays().map(x => [x.name, x.source]), [['S1', 'spotify'], ['S2', 'spotify'], ['S3', 'spotify'], ['N1', 'ncm']]);
});

test('pausing Spotify is not mistaken for the end, not even at 0:00', async t => {
  const p = await open(t, [S(1), N(1)]);
  p.pick(0);
  await p.on('spotify', 'S1');
  await p.send('暂停');
  await settle();
  const { track: song } = p.spotify.player.state;
  p.spotify.player.put({ paused: true, position: 0, track: song, previous: [song] });
  await settle();
  assert.equal(p.state(), 'PAUSED');
  assert.match(p.title(), /^S1/);
  await p.send('继续');
  await p.on('spotify', 'S1');
});

test('pausing while Spotify is still starting keeps it silent', async t => {
  let answer;
  let p;
  p = await open(t, [S(1)], { api: {
    'PUT /api/spotify/play': async body => {
      await new Promise(r => { answer = r; });
      p.window.__spotify.play(body);
      return { body: { ok: true } };
    },
  } });
  p.pick(0);
  await waitFor(() => answer, 'the request');
  p.click('#btn-play');
  answer();
  await settle(150);
  assert.deepEqual(p.sounding(), []);
  assert.equal(p.state(), 'PAUSED');
  assert.deepEqual(p.plays(), []);
  p.click('#btn-play');
  await p.on('spotify', 'S1');
});

test('Spotify starting late, after we moved on, is silenced', async t => {
  let answer;
  let p;
  p = await open(t, [S(1), N(1)], { api: {
    'PUT /api/spotify/play': async body => {
      await new Promise(r => { answer = r; });
      p.window.__spotify.play(body);
      return { body: { ok: true } };
    },
  } });
  p.pick(0);
  await waitFor(() => answer, 'the request');
  p.click('#btn-next');
  await p.on('audio', 'N1');
  answer();
  await settle(150);
  assert.deepEqual(p.sounding(), ['audio']);
});

test('without Premium the reason is given once and every Spotify song is passed over', async t => {
  const p = await open(t, [N(1), S(1), S(2), S(3), N(2)]);
  p.window.eval(`setTimeout(function wait() { if (window.__spotify) window.__spotify.initError = 'account_error'; else setTimeout(wait); })`);
  p.pick(1);
  await p.on('audio', 'N2');
  assert.equal(count(p.chat(), /需要 Spotify Premium/g), 1);
  assert.equal(p.spotify.players.length, 1);
  p.click('#btn-prev');
  await p.on('audio', 'N1');
  assert.equal(count(p.chat(), /需要 Spotify Premium/g), 1);
});

test('a refusal from the server stands for all Spotify songs, and ▶ tries again from there', async t => {
  const error = 'Spotify 只能在运行 Claudio 的电脑上用';
  let refuse = true;
  const p = await open(t, [N(1), S(1), S(2)], { api: {
    'GET /api/spotify/token': () => (refuse ? { status: 403, body: { error } } : { body: { accessToken: 'tok' } }),
  } });
  p.pick(1);
  await waitFor(() => p.state() === 'IDLE' && p.chat().includes(error), 'reason');
  assert.equal(count(p.chat(), /只能在运行/g), 1);
  assert.equal(p.requests.some(r => r.path === SPOTIFY_SDK), false);
  refuse = false;
  p.click('#btn-play');
  await p.on('spotify', 'S1');
});

test('one song Spotify does not accept only skips that song', async t => {
  let p;
  p = await open(t, [S(1), S(2)], { api: {
    'PUT /api/spotify/play': body => {
      if (body.uri.endsWith(':1')) return { status: 400, body: { error: 'uri 不对' } };
      p.window.__spotify.play(body);
      return { body: { ok: true } };
    },
  } });
  p.pick(0);
  await p.on('spotify', 'S2');
  assert.match(p.chat(), /跳过「S1」：uri 不对/);
});

test('Spotify taken over by another device shows as paused, and ▶ takes it back', async t => {
  const p = await open(t, [S(1), N(1)]);
  p.pick(0);
  await p.on('spotify', 'S1');
  p.spotify.player.put({ ...p.spotify.player.state, position: 30_000 });
  await settle();
  p.spotify.player.put(null);
  await waitFor(() => p.state() === 'PAUSED', 'paused');
  p.click('#btn-play');
  await p.on('spotify', 'S1');
  assert.equal(p.spotify.puts.length, 2);
  assert.ok(p.spotify.puts[1].positionMs >= 30_000);
});

test('Spotify losing its connection picks the song up again when it is back', async t => {
  const p = await open(t, [S(1), N(1)]);
  p.pick(0);
  await p.on('spotify', 'S1');
  const sdk = p.spotify.player;
  sdk.put({ ...sdk.state, position: 30_000 });
  await settle();
  sdk.state = null;
  sdk.emit('not_ready', { device_id: 'dev1' });
  await settle();
  assert.equal(p.spotify.puts.length, 1, 'nothing to send it to yet');
  sdk.emit('ready', { device_id: 'dev1b' });
  await p.on('spotify', 'S1');
  assert.equal(p.spotify.puts[1].deviceId, 'dev1b');
  assert.ok(p.spotify.puts[1].positionMs >= 30_000);
  assert.equal(p.plays().length, 1);
});

test('the progress of a Spotify song moves between its events, and can be changed by keyboard', async t => {
  const p = await open(t, [S(1)]);
  p.pick(0);
  await p.on('spotify', 'S1');
  const bar = p.document.querySelector('#progress-bar');
  await waitFor(() => p.document.querySelector('#cur-time').textContent === '0:01', 'time to move');
  bar.dispatchEvent(new p.window.KeyboardEvent('keydown', { key: 'ArrowRight' }));
  await waitFor(() => p.spotify.player.state.position >= 6000, 'seek');
  assert.match(bar.getAttribute('aria-valuetext'), /^0:06 \/ 3:20$/);
});

test('blocked autoplay asks for a click, and the click works', async t => {
  const p = await open(t, [Y(1), S(1)]);
  p.pick(1);
  await p.on('spotify', 'S1');
  p.spotify.player.emit('autoplay_failed');
  await waitFor(() => p.state() === 'PAUSED' && /浏览器拦住了自动播放/.test(p.chat()), 'explanation');
  p.click('#btn-play');
  await p.on('spotify', 'S1');
  p.window.eval(`setTimeout(function wait() { if (window.__yt) window.__yt.blocked = true; else setTimeout(wait); })`);
  p.pick(0);
  await waitFor(() => p.state() === 'PAUSED', 'YouTube blocked');
  p.window.__yt.blocked = false;
  p.click('#btn-play');
  await p.on('youtube', 'Y1');
});

test('volume and mute carry over to every source', async t => {
  const p = await open(t, [Y(1), S(1), N(1)]);
  const vol = p.document.querySelector('#vol');
  vol.value = '30';
  vol.dispatchEvent(new p.window.Event('input'));
  p.pick(0);
  await p.on('youtube', 'Y1');
  assert.equal(p.yt.volume, 30);
  await p.send('静音');
  assert.equal(p.yt.muted, true);
  p.click('#btn-next');
  await p.on('spotify', 'S1');
  assert.equal(p.spotify.player.volume, 0);
  assert.equal(p.audio.muted, true);
  await p.send('静音');
  assert.equal(p.spotify.player.volume, 0.3);
  assert.equal(p.audio.muted, false);
  assert.equal(p.audio.volume, 0.3);
});

test('a NetEase song says whether it is locked or unreachable', async t => {
  const app = await startApp(t);
  await app.post('/api/queue/resolve', { queries: ['locked', 'B'] });
  const p = await openPlayer(t, app);
  await waitFor(() => p.queue().length === 2, 'queue');
  p.click('#btn-play');
  await p.nowPlaying('B');
  assert.match(p.chat(), /跳过「locked」：VIP 或地区限制/);
});

test('DJ picks still being looked up start even if the current song ends first', async t => {
  const app = await startApp(t);
  await app.post('/api/queue/resolve', { queries: ['A'] });
  const p = await openPlayer(t, app);
  await waitFor(() => p.queue().length === 1, 'queue');
  p.click('#queue li');
  await p.nowPlaying('A');
  app.djReplies({ say: '换一批', play: ['P', 'Q', 'R', 'S'] });
  await p.send('换点别的');
  assert.match(p.queueText(), /resolving/);
  p.finishTrack();
  await p.nowPlaying('P');
});

test('the queue names each source, and songs can be reached by keyboard', async t => {
  const p = await open(t, [N(1), Y(1), S(1)]);
  assert.deepEqual([...p.document.querySelectorAll('#queue .src')].map(e => e.textContent), ['网易云', 'YouTube', 'Spotify']);
  const song = p.document.querySelectorAll('#queue button.name')[1];
  song.focus();
  song.click();
  await p.on('youtube', 'Y1');
  assert.equal(p.document.activeElement, song);
  assert.equal(p.document.querySelector('#queue [aria-current="true"] .name').textContent, 'Y1');
});

test('YouTube stays on screen when another tab is opened', async t => {
  const p = await open(t, [Y(1), N(1)]);
  const docked = () => p.document.body.classList.contains('is-docked');
  p.pick(0);
  await p.on('youtube', 'Y1');
  p.click('.tab[data-view="settings"]');
  assert.equal(docked(), true);
  await p.on('youtube', 'Y1');
  p.click('#btn-next'); // 网易云没有画面，不用占地方
  await p.on('audio', 'N1');
  assert.equal(docked(), false);
  p.click('.tab[data-view="player"]');
  assert.equal(docked(), false);
});

// ---- 设置页 ----

async function openSettings(t, { api } = {}) {
  const p = await open(t, [], { api });
  p.click('.tab[data-view="settings"]');
  const $ = s => p.document.querySelector(s);
  const order = () => [...p.document.querySelectorAll('#sources li')].map(li => li.dataset.source);
  await waitFor(() => !$('[data-source="youtube"] [data-move="1"]').disabled, 'settings');
  const submit = field => $(field).closest('form').dispatchEvent(new p.window.Event('submit', { cancelable: true }));
  return Object.assign(p, { $, order, submit, saved: () => p.app.get('/api/settings') });
}

test('sources can be reordered and switched off, but not all of them', async t => {
  const p = await openSettings(t);
  assert.deepEqual(p.order(), ['ncm', 'youtube', 'spotify']);
  p.$('[data-source="spotify"] [data-move="-1"]').focus();
  p.click('[data-source="spotify"] [data-move="-1"]');
  await waitFor(() => p.order()[1] === 'spotify', 'new order');
  assert.equal(p.document.activeElement, p.$('[data-source="spotify"] [data-move="-1"]'));
  assert.equal(p.visibleText('#sources-msg'), 'Spotify 现在排第 2');
  p.click('[data-source="ncm"] [role="switch"]');
  await waitFor(() => p.$('[data-source="ncm"] .source__state').textContent === '已关闭', 'off');
  assert.deepEqual(p.order(), ['spotify', 'youtube', 'ncm']);
  p.click('[data-source="youtube"] [role="switch"]');
  await waitFor(async () => (await p.saved()).settings.sources.length === 1, 'only one left');
  await waitFor(() => p.$('[data-source="youtube"] .source__state').textContent === '已关闭', 'off');
  p.click('[data-source="spotify"] [role="switch"]');
  await waitFor(() => /至少要留一个/.test(p.visibleText('#sources-msg')), 'server refusal');
  assert.equal(p.$('[data-source="spotify"] [role="switch"]').checked, true);
  assert.deepEqual((await p.saved()).settings.sources, ['spotify']);
});

test('keys are write-only: saved, shown as a hint, cleared', async t => {
  const p = await openSettings(t);
  const field = p.$('#set-youtube-key');
  field.value = 'secret-key-1234';
  p.submit('#set-youtube-key');
  await waitFor(() => field.placeholder === '已设置 …1234', 'hint');
  assert.equal(field.value, '');
  p.submit('#set-youtube-key'); // 空着保存不会清掉
  await waitFor(() => field.closest('form').querySelector('.form-msg').textContent === '没有改动', 'nothing to save');
  assert.equal((await p.saved()).settings.youtubeApiKey.set, true);
  p.click('[data-clear="youtubeApiKey"]');
  await waitFor(() => field.placeholder === '', 'cleared');
  assert.equal((await p.saved()).settings.youtubeApiKey.set, false);
});

test('DJ settings: saving one form leaves unsaved text in another alone', async t => {
  const p = await openSettings(t);
  p.$('#set-spotify-id').value = 'half-typed';
  p.$('#set-claude').value = 'C:\\claude.exe';
  p.$('#set-fish-voice').value = 'v1';
  p.submit('#set-claude');
  await waitFor(async () => (await p.saved()).settings.fishVoiceId === 'v1', 'saved');
  assert.equal((await p.saved()).settings.claudeBin, 'C:\\claude.exe');
  assert.equal(p.$('#set-spotify-id').value, 'half-typed');
  p.$('#set-claude').value = '';
  p.submit('#set-claude');
  await waitFor(() => p.$('#set-claude').value !== '' || p.$('#set-claude').dataset.saved !== 'C:\\claude.exe', 'cleared');
  assert.notEqual((await p.saved()).settings.claudeBin, 'C:\\claude.exe');
});

test('connecting Spotify updates the page by itself', async t => {
  const status = { configured: true, connected: false, redirectUri: 'http://127.0.0.1:8080/api/spotify/callback', user: null };
  const p = await openSettings(t, { api: {
    'GET /api/spotify/status': () => ({ body: status }),
    'POST /api/spotify/logout': () => { Object.assign(status, { connected: false, user: null }); return { body: { ok: true } }; },
  } });
  const state = () => p.$('[data-source="spotify"] .source__state').textContent;
  await waitFor(() => state() === '还没连接', 'status');
  assert.equal(p.$('#spotify-redirect').value, status.redirectUri);
  const link = p.$('#spotify-connect');
  assert.equal(link.hidden, false);
  assert.equal(link.target, '_blank');
  link.addEventListener('click', e => e.preventDefault()); // jsdom 不会跳转
  link.click();
  Object.assign(status, { connected: true, user: { name: 'Mia' } });
  await waitFor(() => state() === '已连接 · Mia', 'connected', 4000);
  assert.equal(link.hidden, true);
  p.click('#spotify-logout');
  await waitFor(() => state() === '还没连接' && p.$('#spotify-logout').hidden, 'disconnected');
});

test('Spotify status that is refused shows the reason', async t => {
  const p = await openSettings(t, { api: {
    'GET /api/spotify/status': () => ({ status: 403, body: { error: 'Spotify 只能在运行 Claudio 的电脑上用' } }),
  } });
  await waitFor(() => /只能在运行/.test(p.visibleText('#spotify-msg')), 'reason');
  assert.equal(p.$('#spotify-connect').hidden, true);
});

// ---- service worker ----

test('the service worker leaves the API and other sites alone, and ships every script', async () => {
  const read = f => fs.readFileSync(new URL(`../public/${f}`, import.meta.url), 'utf8');
  const on = {};
  const context = {
    URL, location: { origin: 'http://localhost:8080' }, console,
    self: { addEventListener: (type, fn) => { on[type] = fn; } },
    caches: { match: async () => 'cached', open: async () => ({ put() {} }) },
    fetch: async () => { throw new Error('offline'); },
  };
  vm.runInNewContext(`${read('sw.js')}; this.SHELL = SHELL;`, context);
  const handled = url => {
    let answer = null;
    on.fetch({ request: { url, method: 'GET' }, respondWith: r => { answer = r; } });
    return answer;
  };
  assert.equal(await handled('http://localhost:8080/app.js'), 'cached', 'the cache is there for when the server is not');
  context.fetch = async () => ({ ok: true, clone() {}, fresh: true });
  assert.equal((await handled('http://localhost:8080/app.js')).fresh, true, 'otherwise the newest version wins');
  for (const url of [YT_API, SPOTIFY_SDK, 'http://localhost:8080/api/spotify/token', 'http://localhost:8080/tts/a.mp3']) {
    assert.equal(handled(url), null, url);
  }
  for (const [, src] of read('index.html').matchAll(/<script[^>]+src="([^"]+)"/g)) assert.ok(context.SHELL.includes(src), src);
});

// ---- 审查时发现的问题 ----

// PUT 要一会儿才到 Spotify，到了才开始响
function slowSpotify(page, ms) {
  return { 'PUT /api/spotify/play': async body => {
    await settle(ms);
    const ctl = page().window.__spotify;
    ctl.puts.push(body);
    ctl.play(body);
    return { body: { ok: true } };
  } };
}

test('switching Spotify songs quickly and then pausing leaves silence', async t => {
  let p;
  p = await open(t, [S(1), S(2), S(3)], { api: slowSpotify(() => p, 150) });
  p.pick(0);
  await p.on('spotify', 'S1');
  p.click('#btn-next');
  await settle(30);
  p.click('#btn-next');
  await settle(30);
  p.click('#btn-play');
  await settle(20);
  assert.deepEqual(p.sounding(), [], 'the old song stops at once');
  await settle(500);
  assert.equal(p.state(), 'PAUSED');
  assert.deepEqual(p.sounding(), []);
  p.click('#btn-play');
  await p.on('spotify', 'S3');
});

test('the DJ does not talk over a Spotify song that starts late', async t => {
  let p;
  p = await open(t, [S(1), S(2), S(3)], { voice: true, api: slowSpotify(() => p, 200) });
  p.app.djReplies({ say: '听我说' });
  p.pick(0);
  await p.on('spotify', 'S1');
  p.click('#btn-next');
  await settle(30);
  p.click('#btn-next');
  await p.send('聊聊');
  await p.speaking();
  await settle(500);
  assert.deepEqual(p.sounding(), ['audio']);
});

test('a Spotify song on repeat still moves on at its end', async t => {
  const p = await open(t, [S(1), S(2)]);
  p.pick(0);
  await p.on('spotify', 'S1');
  const sdk = p.spotify.player;
  sdk.put({ ...sdk.state, position: 199_500 });
  await settle();
  sdk.put({ ...sdk.state, position: 100 });
  await p.on('spotify', 'S2');
});

test('one failed token request does not stop a playing Spotify song', async t => {
  let down = false;
  const p = await open(t, [S(1), N(1)], { api: {
    'GET /api/spotify/token': () => (down ? { status: 504, body: { error: 'x' } } : { body: { accessToken: 'tok', expiresAt: 0 } }),
  } });
  p.pick(0);
  await p.on('spotify', 'S1');
  down = true;
  const token = new Promise(r => p.spotify.player.getOAuthToken(r));
  await settle(100);
  down = false;
  assert.equal(await token, 'tok');
  await p.on('spotify', 'S1');
});

test('a device Spotify no longer knows is replaced on the next try', async t => {
  let refuse = true;
  let p;
  p = await open(t, [S(1)], { api: { 'PUT /api/spotify/play': body => {
    if (refuse) return { status: 404, body: { error: '不认识' } };
    p.window.__spotify.play(body);
    return { body: { ok: true } };
  } } });
  p.pick(0);
  await waitFor(() => p.chat().includes('不认识'), 'reason');
  refuse = false;
  p.click('#btn-play');
  await p.on('spotify', 'S1');
  assert.equal(p.window.__spotify.players.length, 2);
});

test('asking for a song by name tries its source again', async t => {
  const sdk = { [YT_API]: false };
  const p = await open(t, [Y(1), N(1)], { sdk, api: {
    'POST /api/chat': () => ({ body: { kind: 'music', query: 'Y9', autoplay: true, hits: [Y(9)], queue: [Y(9), N(1)], playId: Y(9).id } }),
  } });
  p.pick(0);
  await p.on('audio', 'N1');
  delete sdk[YT_API];
  await p.send('来一首 youtube: Y9');
  await p.on('youtube', 'Y9');
});

test('seeking in a YouTube song that has not started yet is kept', async t => {
  const p = await open(t, [Y(1), Y(2)]);
  p.pick(0);
  await p.on('youtube', 'Y1');
  p.click('#btn-play');
  await settle();
  p.yt.error(100);
  await waitFor(() => p.title().startsWith('Y2'), 'Y2');
  await settle();
  for (let i = 0; i < 4; i++) {
    p.document.querySelector('#progress-bar').dispatchEvent(new p.window.KeyboardEvent('keydown', { key: 'ArrowRight' }));
  }
  p.click('#btn-play');
  await p.on('youtube', 'Y2');
  assert.equal(p.yt.pos, 20);
});

test('pausing before YouTube was asked to play does not undo a later click in the picture', async t => {
  const p = await open(t, [Y(1), Y(2)]);
  p.pick(0);
  await p.on('youtube', 'Y1');
  p.click('#btn-play');
  await settle();
  p.yt.error(100);
  await waitFor(() => p.title().startsWith('Y2'), 'Y2');
  await p.send('暂停');
  await settle();
  p.yt.playVideo();
  await p.on('youtube', 'Y2');
  await settle();
  assert.equal(p.state(), 'PLAYING');
});

test('why the DJ cannot speak is said once', async t => {
  const p = await open(t, [N(1)], { api: { 'POST /api/say': () => ({ status: 500, body: { error: '没有中文语音' } }) } });
  await p.send('你好');
  await waitFor(() => p.chat().includes('没有中文语音'), 'reason');
  await p.send('在吗');
  await settle();
  assert.equal(count(p.chat(), /没有中文语音/g), 1);
});

test('a new queue without the current song starts from its top afterwards', async t => {
  let queue = [N(1), N(2)];
  const p = await open(t, queue, {});
  p.pick(0);
  await p.on('audio', 'N1');
  await p.app.post('/api/queue/resolve', { queries: ['P1', 'P2'] });
  await waitFor(() => p.queue().join() === 'P1,P2', 'new queue');
  assert.equal(p.document.querySelector('#queue li.current'), null);
  p.finishTrack();
  await p.on('audio', 'P1');
});
