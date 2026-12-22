import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { startApp, waitFor } from './helpers/app.js';
import { openPlayer } from './helpers/player.js';

// src/lyrics.js 会带进来 SQLite 和真的网易云包：数据库放临时目录，包的两个函数换掉
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-lyrics-'));
process.env.CLAUDIO_DATA_DIR = dir;
const state = await import('../src/state.js');
const db = state.init();
after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
delete process.env.CLAUDIO_DATA_DIR;
const { parse, pickSame, lyricsFor } = await import('../src/lyrics.js');
const { default: nm } = await import('NeteaseCloudMusicApi');

const times = found => found.lines.map(l => [l.t, l.text]);

// ---- 读歌词 ----

test('歌词: a line with several stamps is sung several times, in order', () => {
  const found = parse({ lrc: '[ti:歌]\n[by:某人]\n[00:30.50][01:10.250]副歌\n[00:12.00]第一句\r\n[00:20]第二句\n[00:25.00]\n' });
  assert.equal(found.synced, true);
  assert.deepEqual(times(found), [[12, '第一句'], [20, '第二句'], [30.5, '副歌'], [70.25, '副歌']]);
});

test('歌词: a positive offset makes every line earlier, and translations still line up', () => {
  const found = parse({ lrc: '[offset:500]\n[00:00.20]a\n[00:12.345]b', tlyric: '[by:x]\n[00:12.34]乙' });
  assert.deepEqual(found.lines, [
    { t: 0, text: 'a', translation: null },
    { t: 11.845, text: 'b', translation: '乙' },
  ]);
});

test('歌词: NetEase\'s JSON credit lines are left out', () => {
  const credit = '{"t":0,"c":[{"tx":"作曲: "},{"tx":"柳重言","li":"http://p1.music.126.net/x.jpg"}]}\n';
  assert.deepEqual(times(parse({ lrc: `${credit}[00:00.00-1] 作词 : 某某\n[00:16.21]还没` })), [[0, '作词 : 某某'], [16.21, '还没']]);
  assert.deepEqual(times(parse({ lrc: `${credit}没有时间的歌词` })), [[null, '没有时间的歌词']]);
});

test('歌词: without stamps it is plain text', () => {
  assert.deepEqual(parse({ lrc: '[by:某人]\n第一句\n\n第二句\n' }), {
    synced: false,
    lines: [{ t: null, text: '第一句', translation: null }, { t: null, text: '第二句', translation: null }],
  });
});

test('歌词: instrumentals and songs with only credits have none', () => {
  const none = { synced: false, lines: [] };
  for (const lrc of [
    '', '[by:某人]', '[00:00.00]作曲 : 某某\n[00:01.00]编曲 : 某某', '作曲：某某',
    '[00:00.00]作曲 : 某某\n[99:00.00]纯音乐，请欣赏', '[00:00.00]此歌曲为没有填词的纯音乐，请您欣赏',
  ]) assert.deepEqual(parse({ lrc }), none, lrc);
});

// ---- 给 Spotify 的歌找网易云上的同一首 ----

const song = (name, artist, seconds, id = name) => ({ id, name, artists: [artist].flat(), duration: seconds * 1000 });
const picked = (track, ...hits) => pickSame(track, hits).map(c => c.hit.id);

test('同一首: notes like feat. and Remastered do not matter', () => {
  assert.deepEqual(picked(song('Stay (feat. Mikky Ekko)', 'Rihanna', 240), song('Stay', 'Rihanna', 240)), ['Stay']);
  assert.deepEqual(picked(song('Bohemian Rhapsody - Remastered 2011', 'Queen', 354), song('Bohemian Rhapsody', 'Queen', 355)), ['Bohemian Rhapsody']);
  assert.deepEqual(picked(song('Halo', 'Beyonce', 261), song('Halo', 'Beyoncé', 261)), ['Halo']);
});

test('同一首: traditional and simplified Chinese are the same song', () => {
  for (const [trad, simp, a, b] of [
    ['告白氣球', '告白气球', '周杰倫', '周杰伦'], ['後來', '后来', '劉若英', '刘若英'],
    ['聽媽媽的話', '听妈妈的话', 'Jay Chou', '周杰伦'], ['吻別', '吻别', '張學友', '张学友'],
    ['泡沫', '泡沫', '鄧紫棋', 'G.E.M.邓紫棋'],
  ]) assert.deepEqual(picked(song(trad, a, 200), song(simp, b, 201)), [simp], trad);
});

test('同一首: an English artist name is fine when the length is equal', () => {
  const track = song('晴天', 'Jay Chou', 269);
  assert.deepEqual(picked(track, song('晴天', '周杰伦', 270)), ['晴天']);
  assert.deepEqual(picked(track, song('晴天', '周杰伦', 290)), []);
  assert.deepEqual(picked(track, { ...song('晴天', '周杰伦', 0), duration: null }), []);
});

test('同一首: a different song is refused', () => {
  assert.deepEqual(picked(song('Hello', 'Adele', 295), song('Hello', 'Lionel Richie', 295)), [], 'same title, same length');
  assert.deepEqual(picked(song('白玫瑰', '陈奕迅', 240), song('红玫瑰', '陈奕迅', 240)), [], 'same artist, nearly the same title');
  assert.deepEqual(picked(song('Yellow', 'Coldplay', 267), song('Fix You', 'Coldplay', 267)), []);
  assert.deepEqual(picked(song('後來', '劉若英', 340), song('后来', '刘若英', 200)), [], 'a guess needs the length to agree');
});

test('同一首: the closest length by the same artist comes first', () => {
  assert.deepEqual(picked(song('晴天', '周杰伦', 269),
    song('晴天 (Live)', '周杰伦', 300, 'live'), song('晴天', '某翻唱', 269, 'cover'), song('晴天', '周杰伦', 269, 'studio')), ['studio', 'live']);
});

// 冒充网易云：hits 是搜到的歌，lrc 是 id → 歌词
function fakeNetEase(t, hits, lrc) {
  const calls = [];
  t.mock.method(nm, 'search', async ({ keywords }) => {
    calls.push(keywords);
    return { status: 200, body: { result: { songs: hits.map(h => ({ ...h, artists: h.artists.map(name => ({ name })) })) } } };
  });
  t.mock.method(nm, 'lyric', async ({ id }) => {
    calls.push(id);
    if (lrc[id] instanceof Error) throw lrc[id];
    return { status: 200, body: { lrc: { lyric: lrc[id] ?? '' } } };
  });
  return calls;
}
const spotify = (id, ...rest) => ({ ...song(...rest), source: 'spotify', id: `spotify:track:${id}` });

test('Spotify: lyrics come from the same song on NetEase, asked for once', async t => {
  const calls = fakeNetEase(t, [song('晴天', '周杰伦', 269, 1), song('晴天', '周杰伦', 270, 2)], { 2: '[00:29.00]故事的小黄花' });
  const track = spotify('a', '晴天 - Remastered 2020', ['周杰倫', 'X'], 269);
  const found = await lyricsFor(track);
  assert.deepEqual([found.synced, ...times(found)], [true, [29, '故事的小黄花']]);
  assert.deepEqual(calls, ['晴天 周杰倫', '1', '2'], 'the first match had no lyrics');
  await lyricsFor(track);
  assert.equal(calls.length, 3);
});

test('Spotify: a version of another length gives the words without times', async t => {
  fakeNetEase(t, [song('晴天', '周杰伦', 269, 1)], { 1: '[00:29.00]故事的小黄花' });
  assert.deepEqual(await lyricsFor(spotify('b', '晴天 - Live', '周杰倫', 300)), {
    synced: false, lines: [{ t: null, text: '故事的小黄花', translation: null }],
  });
});

test('Spotify: no match means no lyrics; a failure is not remembered', async t => {
  const lrc = { 1: new Error('ENOTFOUND') };
  fakeNetEase(t, [song('Yellow', 'Coldplay', 267, 1)], lrc);
  assert.deepEqual((await lyricsFor(spotify('c', 'Clocks', 'Coldplay', 267))).lines, []);
  const yellow = spotify('d', 'Yellow', 'Coldplay', 267);
  await assert.rejects(lyricsFor(yellow), /ENOTFOUND/);
  lrc[1] = '[00:33.00]Look at the stars';
  assert.equal((await lyricsFor(yellow)).lines.length, 1);
});

test('GET /api/lyrics', async t => {
  const app = await startApp(t, { lyrics: { 1: { lrc: '[00:01.00]hi', tlyric: '[00:01.00]嗨' }, 2: 'offline' } });
  assert.deepEqual(await app.get('/api/lyrics?source=ncm&id=1'), { synced: true, lines: [{ t: 1, text: 'hi', translation: '嗨' }] });
  assert.deepEqual(await app.get('/api/lyrics?source=ncm&id=3'), { synced: false, lines: [] });
  const status = async q => (await fetch(`${app.base}/api/lyrics?${q}`)).status;
  assert.equal(await status('source=ncm&id=2'), 502);
  assert.equal(await status('source=youtube&id=1'), 400);
  assert.equal(await status('source=ncm'), 400);
});

// ---- 播放页 ----

const item = (source, id, name) => ({ query: name, source, id, name, artists: ['Tester'], album: null, duration: 200_000, status: 'matched' });
const A = item('ncm', 1, 'A'), B = item('ncm', 2, 'B'), Y = item('youtube', 'youtube:v', 'Y');
const words = (...text) => ({ body: { synced: true, lines: text.map((x, i) => ({ t: 10 * (i + 1), text: x, translation: null })) } });
const NOTHING = { body: { synced: false, lines: [] } };

async function open(t, queue, lyrics) {
  const app = await startApp(t);
  const p = await openPlayer(t, app, { next: queue, api: { 'GET /api/lyrics': (_, query) => lyrics(query.get('id'), query) } });
  await waitFor(() => p.queue().length === queue.length, 'queue');
  Object.assign(p, {
    pick: i => p.document.querySelectorAll('#queue li')[i].click(),
    panel: () => ['lyrics', 'queue'].filter(id => !p.document.getElementById(id).hidden).join(),
    toggle: () => !p.document.querySelector('#show-lyrics').hidden,
    lines: () => [...p.document.querySelectorAll('.lyrics__line')].map(e => e.textContent),
    current: () => p.document.querySelector('.lyrics__line.current')?.textContent,
    at(sec) { p.audio.currentTime = sec; p.audio.dispatchEvent(new p.window.Event('timeupdate')); },
    asked: () => p.requests.filter(r => r.path === '/api/lyrics').length,
  });
  return p;
}
const settle = (ms = 60) => new Promise(r => setTimeout(r, ms));

test('lyrics show up by default and follow the song', async t => {
  let asked;
  const p = await open(t, [A], (_, query) => { asked = query; return words('one', 'two', 'three'); });
  assert.equal(p.panel(), 'queue');
  p.pick(0);
  await waitFor(() => p.panel() === 'lyrics', 'lyrics');
  assert.deepEqual([...asked], [['source', 'ncm'], ['id', '1'], ['name', 'A'], ['duration', '200000'], ['artist', 'Tester']]);
  assert.deepEqual(p.lines(), ['one', 'two', 'three']);
  assert.equal(p.current(), undefined, 'nothing is sung yet');
  for (const [sec, line] of [[10, 'one'], [19, 'one'], [25, 'two'], [180, 'three'], [12, 'one']]) {
    p.at(sec);
    assert.equal(p.current(), line, `at ${sec}`);
    assert.equal(p.document.querySelectorAll('.lyrics__line.current').length, 1);
  }
});

test('clicking a line jumps there, also while paused', async t => {
  const p = await open(t, [A], () => words('one', 'two', 'three'));
  p.pick(0);
  await waitFor(() => p.lines().length === 3, 'lyrics');
  await p.nowPlaying('A');
  p.document.querySelectorAll('.lyrics__line')[1].click();
  assert.equal(p.audio.currentTime, 20);
  assert.equal(p.current(), 'two');
  p.click('#btn-play');
  p.document.querySelectorAll('.lyrics__line')[2].click();
  assert.equal(p.current(), 'three');
  assert.equal(p.audio.paused, true);
});

test('scrolling by hand stops the following for 4 seconds', async t => {
  const p = await open(t, [A], () => words('one', 'two', 'three'));
  p.pick(0);
  await waitFor(() => p.lines().length === 3, 'lyrics');
  let now = Date.now();
  p.window.Date.now = () => now;
  // jsdom 不排版：每句假装高 100，框高 100
  const box = p.document.querySelector('#lyrics');
  Object.defineProperty(box, 'clientHeight', { value: 100 });
  [...box.children].forEach((el, i) => Object.defineProperties(el, { offsetTop: { value: i * 100 }, offsetHeight: { value: 100 } }));
  p.at(20);
  assert.equal(box.scrollTop, 100);
  box.dispatchEvent(new p.window.Event('wheel'));
  box.scrollTop = 7;
  p.at(30);
  assert.equal(p.current(), 'three', 'still highlighted');
  assert.equal(box.scrollTop, 7);
  now += 3000;
  box.dispatchEvent(new p.window.Event('scroll')); // 惯性还在滚
  now += 3000;
  p.at(31);
  assert.equal(box.scrollTop, 7);
  now += 1001;
  p.at(32);
  assert.equal(box.scrollTop, 200, 'comes back without waiting for the next line');
});

test('an answer that comes after the song changed is dropped', async t => {
  let release;
  const p = await open(t, [A, B], id => (id === '1' ? new Promise(r => { release = () => r(words('from A')); }) : words('from B')));
  p.pick(0);
  await waitFor(() => release, 'the first request');
  p.pick(1);
  await waitFor(() => p.lines()[0] === 'from B', 'lyrics of B');
  release();
  await settle();
  assert.deepEqual(p.lines(), ['from B']);
});

test('YouTube and songs without lyrics show the queue, with nothing to toggle', async t => {
  const p = await open(t, [A, Y, B], id => (id === '1' ? words('one') : NOTHING));
  for (const i of [1, 2]) {
    p.pick(0);
    await waitFor(() => p.panel() === 'lyrics', 'lyrics');
    p.pick(i);
    await waitFor(() => p.panel() === 'queue', 'the queue');
    assert.equal(p.toggle(), false);
    assert.equal(p.document.querySelector('#show-queue').disabled, true);
  }
  assert.equal(p.asked(), 3, 'YouTube is never looked up');
});

test('the queue does not blink while looking for lyrics that are not there', async t => {
  let release;
  const p = await open(t, [A], () => new Promise(r => { release = r; }));
  p.pick(0);
  await waitFor(() => release, 'the request');
  assert.equal(p.panel(), 'queue');
  release(NOTHING);
  await settle();
  assert.equal(p.panel(), 'queue');
});

test('the choice of panel is remembered', async t => {
  const p = await open(t, [A, B], () => words('one'));
  p.pick(0);
  await waitFor(() => p.panel() === 'lyrics', 'lyrics');
  p.click('#show-queue');
  assert.equal(p.panel(), 'queue');
  assert.equal(p.window.localStorage.getItem('panel'), 'queue');
  p.pick(1);
  await waitFor(() => p.asked() === 2, 'the second request');
  await settle();
  assert.deepEqual([p.panel(), p.toggle()], ['queue', true]);
  p.click('#show-lyrics');
  assert.equal(p.panel(), 'lyrics');
  assert.equal(p.window.localStorage.getItem('panel'), 'lyrics');
});

test('a new queue around the same song leaves the lyrics alone; a failed lookup is retried', async t => {
  let fail = true;
  const p = await open(t, [A, B], () => (fail ? { status: 502, body: { error: 'ENOTFOUND' } } : words('one', 'two')));
  p.pick(0);
  await waitFor(() => p.asked() === 1, 'the request');
  await settle();
  assert.equal(p.panel(), 'queue');
  fail = false;
  p.pick(0);
  await waitFor(() => p.panel() === 'lyrics', 'lyrics');
  const first = p.document.querySelector('.lyrics__line');
  p.window.eval(`renderQueue(${JSON.stringify([B, A])})`);
  assert.deepEqual(p.queue(), ['B', 'A']);
  p.pick(1);
  await settle();
  assert.equal(p.document.querySelector('.lyrics__line'), first, 'not drawn again');
  assert.equal(p.asked(), 2);
});
