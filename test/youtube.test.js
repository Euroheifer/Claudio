import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { startApp, waitFor } from './helpers/app.js';

const KEY = 'AIza-very-secret-1234';

const video = (id, title, channel, duration = 'PT3M', extra = {}) => ({
  id,
  snippet: { title, channelTitle: channel, liveBroadcastContent: extra.live ?? 'none' },
  contentDetails: { duration, contentRating: extra.rating ? { ytRating: extra.rating } : {} },
  status: { embeddable: extra.embeddable ?? true },
});
const escape = s => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const apiError = (status, reason, message, details) => ({
  status, body: { error: { code: status, message, errors: [{ reason, message }], details } },
});

// 冒充 Data API：videos 是库里的视频；fail.search / fail.videos 让对应的接口出错
// timeout 平时用正常的长度：太短的话机器卡一下就算超时，测试会偶尔失败
async function startYouTube(t, { videos = [], sources = ['youtube'], timeout = 8000 } = {}) {
  const yt = { videos, fail: {}, calls: [] };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const method = url.pathname.slice(1);
    yt.calls.push({ method, params: Object.fromEntries(url.searchParams) });
    const fail = yt.fail[method];
    if (fail === 'hang') return;
    if (fail === 'drop') return req.socket.destroy();
    res.statusCode = fail?.status ?? 200;
    if (fail) return res.end(typeof fail.body === 'string' ? fail.body : JSON.stringify(fail.body));
    res.end(JSON.stringify({
      items: method === 'search'
        ? yt.videos.map(({ id, snippet: s }) => ({
          id: { kind: 'youtube#video', videoId: id },
          snippet: { ...s, title: escape(s.title), channelTitle: escape(s.channelTitle) },
        }))
        // 顺序故意和请求的不一样
        : yt.videos.filter(v => url.searchParams.get('id').split(',').includes(v.id)).reverse(),
    }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });

  process.env.YOUTUBE_API_BASE = `http://127.0.0.1:${server.address().port}`;
  process.env.YOUTUBE_TIMEOUT_MS = String(timeout);
  const app = await startApp(t);
  let log = '';
  for (const s of [app.proc.stdout, app.proc.stderr]) s.on('data', d => { log += d; });
  const put = await fetch(`${app.base}/api/settings`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ youtubeApiKey: KEY, sources }),
  });
  yt.ready = (await put.json()).ready;
  yt.app = app;
  yt.log = () => log;
  yt.find = q => app.post('/api/chat', { message: `搜歌 ${q}` });
  yt.count = method => yt.calls.filter(c => c.method === method).length;
  return yt;
}

test('youtube: is ready once a key is saved, and turns videos into tracks', async t => {
  const yt = await startYouTube(t, { videos: [
    video('aaa', `Rock & Roll "Ain't" &amp;`, 'Led Zeppelin - Topic', 'PT1H2M3S'),
    video('bbb', 'Short one', 'Someone', 'PT45S'),
  ] });
  assert.deepEqual(yt.ready, ['youtube']);
  const { hits } = await yt.find('rock');
  assert.deepEqual(hits, [
    { source: 'youtube', id: 'youtube:aaa', name: `Rock & Roll "Ain't" &amp;`, artists: ['Led Zeppelin'], album: null, duration: 3723000 },
    { source: 'youtube', id: 'youtube:bbb', name: 'Short one', artists: ['Someone'], album: null, duration: 45000 },
  ]);
  const { params } = yt.calls[0];
  assert.deepEqual(
    [params.q, params.type, params.videoCategoryId, params.videoEmbeddable, params.part],
    ['rock', 'video', '10', 'true', 'snippet'],
  );
});

test('youtube: leaves out what the embedded player cannot play as a song', async t => {
  const yt = await startYouTube(t, { videos: [
    video('noembed', 'a', 'c', 'PT3M', { embeddable: false }),
    video('live', 'b', 'c', 'P0D', { live: 'live' }),
    video('zero', 'd', 'c', 'P0D'),
    video('adult', 'e', 'c', 'PT3M', { rating: 'ytAgeRestricted' }),
    video('ok', 'f', 'c'),
  ] });
  assert.deepEqual((await yt.find('x')).hits.map(h => h.id), ['youtube:ok']);
});

test('youtube: exact official audio goes first and hour-long loops last', async t => {
  const yt = await startYouTube(t, { videos: [
    video('loop', 'Yellow 1 hour loop', 'Loops', 'PT1H'),
    video('mv', 'Coldplay - Yellow (Official Video)', 'Coldplay'),
    video('other', 'Yellow', 'Cover Band - Topic'),
    video('audio', 'Yellow', 'Coldplay - Topic'),
  ] });
  const ids = async q => (await yt.find(q)).hits.map(h => h.id.slice(8));
  assert.deepEqual(await ids('Yellow - Coldplay'), ['audio', 'mv', 'other', 'loop']);
  assert.deepEqual(await ids('Yellow'), ['mv', 'other', 'audio', 'loop']);
  assert.deepEqual(await ids('Yellow 1 hour'), ['loop', 'mv', 'other', 'audio']);
});

test('youtube: the same search again costs no request until the cache expires', async t => {
  const yt = await startYouTube(t, { videos: [video('aaa', 'Yellow', 'Coldplay')] });
  yt.app.setNow('2026-01-01T00:00:00Z');
  const first = await yt.find('Yellow  Coldplay');
  assert.deepEqual((await yt.find('yellow coldplay')).hits, first.hits);
  assert.equal(yt.calls.length, 2); // search + videos 各一次
  yt.app.setNow('2026-01-09T00:00:00Z');
  await yt.find('yellow coldplay');
  assert.equal(yt.count('search'), 2);
});

test('youtube: "nothing found" is remembered for a day only', async t => {
  const yt = await startYouTube(t);
  yt.app.setNow('2026-01-01T00:00:00Z');
  await yt.find('new song');
  await yt.find('new song');
  assert.equal(yt.calls.length, 1);
  yt.videos = [video('aaa', 'New Song', 'A')];
  yt.app.setNow('2026-01-02T01:00:00Z');
  assert.equal((await yt.find('new song')).hits.length, 1);
});

test('youtube: the cache holds 200 searches and drops the oldest, even for numeric titles', async t => {
  const yt = await startYouTube(t);
  const queries = Array.from({ length: 201 }, (_, i) => String(3000 - i));
  // 一批里谁先搜完不一定，所以最旧的两个单独搜；每批小一点，慢机器上也不会超时
  for (const q of queries.slice(0, 2)) await yt.find(q);
  for (let i = 2; i < queries.length; i += 10) {
    await yt.app.post('/api/queue/resolve', { queries: queries.slice(i, i + 10) });
  }
  assert.equal(yt.count('search'), 201);
  await yt.find('2800'); // 最新的还在
  await yt.find('2999'); // 第二旧的也在
  assert.equal(yt.count('search'), 201);
  await yt.find('3000'); // 最旧的被挤掉了
  assert.equal(yt.count('search'), 202);
});

test('youtube: when only the details fail, songs still come back, without a duration', async t => {
  const yt = await startYouTube(t, { videos: [video('aaa', "Don't Panic", 'Coldplay - Topic')] });
  yt.app.setNow('2026-01-01T00:00:00Z');
  yt.fail.videos = { status: 500, body: 'oops' };
  const r = await yt.find('panic');
  assert.equal(r.error, undefined);
  assert.deepEqual(r.hits, [
    { source: 'youtube', id: 'youtube:aaa', name: "Don't Panic", artists: ['Coldplay'], album: null, duration: null },
  ]);
  await yt.find('panic');
  assert.equal(yt.count('search'), 1);
  yt.fail = {};
  yt.app.setNow('2026-01-01T02:00:00Z');
  assert.equal((await yt.find('panic')).hits[0].duration, 180000);
});

test('youtube: each failure is explained, is not cached, and never shows the key', async t => {
  const yt = await startYouTube(t, { videos: [video('aaa', 'Yellow', 'Coldplay')] });
  const cases = [
    [apiError(400, 'badRequest', `API key not valid. ${KEY}`, [{ reason: 'API_KEY_INVALID' }]), /key 不对/],
    [apiError(403, 'quotaExceeded', 'The request cannot be completed'), /用完了.*太平洋时间午夜/],
    [apiError(429, 'rateLimitExceeded', "Quota exceeded for quota metric 'Search Queries' and limit 'Search Queries per day'"), /用完了.*太平洋时间午夜/],
    [apiError(429, 'rateLimitExceeded', 'Too many requests'), /太频繁/],
    [apiError(403, 'accessNotConfigured', `not been used ${KEY}`, [{ reason: 'SERVICE_DISABLED' }]), /还没启用 YouTube Data API v3/],
    [apiError(403, 'forbidden', 'blocked', [{ reason: 'API_KEY_SERVICE_BLOCKED' }]), /使用限制/],
    [{ status: 503, body: `<html>${KEY}` }, /错误 503/],
    [{ status: 200, body: '<html>login</html>' }, /连不上/],
    ['drop', /连不上/],
  ];
  for (const [fail, expected] of cases) {
    yt.fail.search = fail;
    const r = await yt.find('yellow');
    assert.match(r.error, expected);
    assert.doesNotMatch(JSON.stringify(r), /very-secret/);
  }
  yt.fail = {};
  assert.equal((await yt.find('yellow')).hits.length, 1);
  assert.doesNotMatch(yt.log(), /very-secret/);
});

test('youtube: no answer at all is explained as a timeout', async t => {
  const yt = await startYouTube(t, { timeout: 300 });
  yt.fail.search = 'hang';
  assert.match((await yt.find('yellow')).error, /超时/);
});

test('youtube: picks up what NetEase does not have', async t => {
  const yt = await startYouTube(t, { videos: [video('aaa', 'Rare', 'A')], sources: ['ncm', 'youtube'] });
  const { items } = await yt.app.post('/api/queue/resolve', { queries: ['common', 'nohit rare'] });
  assert.deepEqual(items.map(i => [i.source, i.status]), [['ncm', 'matched'], ['youtube', 'matched']]);
  assert.equal(yt.count('search'), 1); // 网易云有的不去花配额
});

test('youtube: can be asked for by name', async t => {
  const yt = await startYouTube(t, { videos: [video('aaa', 'Yellow', 'Coldplay')], sources: ['ncm', 'youtube'] });
  const r = await yt.app.post('/api/chat', { message: '来一首 youtube: Yellow' });
  assert.deepEqual([r.query, r.autoplay, r.hits[0].id], ['Yellow', true, 'youtube:aaa']);
  assert.equal(yt.calls[0].params.q, 'Yellow');
});

test('youtube: a DJ pick that names it is looked up only there, and the DJ remembers naming it', async t => {
  const yt = await startYouTube(t, { videos: [video('aaa', '小星星', '汪苏泷')], sources: ['ncm', 'youtube'] });
  yt.app.djReplies({ say: '好', play: ['youtube: 小星星 - 汪苏泷', '晴天 - 周杰伦'] });
  const r = await yt.app.post('/api/chat', { message: '在youtube上帮我找汪苏泷的歌' });
  assert.deepEqual(r.play, ['小星星 - 汪苏泷', '晴天 - 周杰伦']);
  const queue = await waitFor(async () => {
    const q = await yt.app.get('/api/next');
    return q.length && q;
  }, 'queue');
  assert.deepEqual(queue.map(x => [x.source, x.query]), [['youtube', '小星星 - 汪苏泷'], ['ncm', '晴天 - 周杰伦']]);
  assert.deepEqual(yt.calls.filter(c => c.method === 'search').map(c => c.params.q), ['小星星 - 汪苏泷']);
  await yt.app.post('/api/chat', { message: '再来几首' });
  assert.match(yt.app.lastSystemPrompt(), /推荐：youtube: 小星星 - 汪苏泷、晴天 - 周杰伦/);
});

test('youtube: a pick that names it does not fall back to another source', async t => {
  const yt = await startYouTube(t, { sources: ['ncm', 'youtube'] });
  const resolve = async q => (await yt.app.post('/api/queue/resolve', { queries: [q] })).items[0];
  assert.deepEqual(await resolve('youtube: Yellow'), { query: 'Yellow', status: 'no-match' });
  yt.fail.search = { status: 503, body: 'oops' };
  const item = await resolve('youtube: Clocks');
  assert.equal(item.status, 'error');
  assert.match(item.error, /YouTube.*503/);
});

test('youtube: a video that cannot be played here is replaced by another upload of the same song', async t => {
  const yt = await startYouTube(t, { videos: [
    video('official', '周旋', 'Yitai Wang - Topic', 'PT3M10S'),
    video('other', '危险派对', 'Yitai Wang - Topic'),
    video('cover', '周旋 - 王以太（翻唱）', '小明', 'PT3M10S'),
    video('live', '王以太《周旋》一小时合集', '循环君', 'PT1H'),
    video('fan', '【動態歌詞】王以太 - 周旋', '歌词频道', 'PT3M12S'),
  ] });
  await yt.app.post('/api/queue/resolve', { queries: ['周旋 - 王以太', '网易云: 危险派对'] });
  const before = await yt.app.get('/api/next');
  assert.equal(before[0].id, 'youtube:official');
  const searches = yt.count('search');
  const r = await yt.app.post('/api/queue/replace', { id: 'youtube:official' });
  assert.equal(r.id, 'youtube:fan');
  assert.deepEqual((await yt.app.get('/api/next')).map(s => s.id), ['youtube:fan', before[1].id]); // 位置不变
  assert.equal(yt.count('search'), searches, 'the search was already cached');

  // 换的这个也不行：再换，不会换回来，也不会换成别的歌
  assert.equal((await yt.app.post('/api/queue/replace', { id: 'youtube:fan' })).id, 'youtube:cover');
  assert.match((await yt.app.post('/api/queue/replace', { id: 'youtube:cover' })).error, /没有别的视频/);
  // 以后搜歌也不再选放不了的
  assert.deepEqual((await yt.find('周旋 - 王以太')).hits.map(h => h.id), ['youtube:other', 'youtube:live']);
});

test('youtube: the song is still recognised when only the artist was searched for', async t => {
  const yt = await startYouTube(t, { videos: [
    video('official', '周旋', 'Yitai Wang - Topic', 'PT3M10S'),
    video('drama', '周旋 第一集', '电视剧频道', 'PT5M'),
    video('fan', '王以太 - 周旋 (Lyrics)', 'Some Fan', 'PT3M11S'),
  ] });
  await yt.app.post('/api/queue/resolve', { queries: ['youtube: 王以太'] });
  assert.equal((await yt.app.get('/api/next'))[0].id, 'youtube:official');
  assert.equal((await yt.app.post('/api/queue/replace', { id: 'youtube:official' })).id, 'youtube:fan');
  // 电视剧不是这首歌，宁可跳过
  assert.match((await yt.app.post('/api/queue/replace', { id: 'youtube:fan' })).error, /没有别的视频/);
});

test('youtube: a song asked for as "singer - title" is not replaced by another song of that singer', async t => {
  const yt = await startYouTube(t, { videos: [
    video('official', '周杰倫 Jay Chou【晴天 Sunny Day】-Official Music Video', '周杰倫 Jay Chou', 'PT4M30S'),
    video('other', '周杰倫 Jay Chou【稻香 Rice Field】-Official Music Video', '周杰倫 Jay Chou', 'PT3M43S'),
    video('fan', '晴天 周杰伦 歌词版', '网友', 'PT4M29S'),
  ] });
  await yt.app.post('/api/queue/resolve', { queries: ['周杰伦 - 晴天'] });
  assert.equal((await yt.app.get('/api/next'))[0].id, 'youtube:official');
  assert.equal((await yt.app.post('/api/queue/replace', { id: 'youtube:official' })).id, 'youtube:fan');
  assert.match((await yt.app.post('/api/queue/replace', { id: 'youtube:fan' })).error, /没有别的视频/);
});

test('youtube: only YouTube songs in the queue can be replaced', async t => {
  const yt = await startYouTube(t, { sources: ['ncm'] });
  await yt.app.post('/api/queue/resolve', { queries: ['A'] });
  const [a] = await yt.app.get('/api/next');
  assert.match((await yt.app.post('/api/queue/replace', { id: a.id })).error, /not a YouTube song/);
  assert.match((await yt.app.post('/api/queue/replace', { id: 'youtube:gone' })).error, /not a YouTube song/);
});

test('youtube: when every upload found is refused, it searches in other ways before giving up', async t => {
  const yt = await startYouTube(t, { videos: [
    video('official', '周旋', 'Yitai Wang - Topic', 'PT3M10S'),
    video('cover', '周旋 - 王以太（翻唱）', '小明', 'PT3M10S'),
  ] });
  await yt.app.post('/api/queue/resolve', { queries: ['周旋 - 王以太'] });
  const replace = async id => (await yt.app.post('/api/queue/replace', { id: `youtube:${id}` })).id;
  yt.videos.push(video('lyrics', '王以太 周旋 歌词版', '网友', 'PT3M10S')); // 只有换一种搜法才搜得到
  assert.equal(await replace('official'), 'youtube:lyrics', 'an original comes before the cover');
  assert.deepEqual(yt.calls.filter(c => c.method === 'search').map(c => c.params.q), ['周旋 - 王以太', '周旋 王以太 歌词']);
  yt.videos.push(video('live', '王以太《周旋》现场', '音乐节', 'PT3M30S'));
  assert.equal(await replace('lyrics'), 'youtube:live');
  yt.fail.search = apiError(403, 'quotaExceeded', 'no more');
  assert.equal(await replace('live'), 'youtube:cover', 'the cover is still better than nothing');
});
