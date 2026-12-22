// 时区：默认新加坡。`export TZ=...` 可覆盖。
// 必须在所有 import 之前设置，确保 Date 全程统一。
process.env.TZ ??= 'Asia/Singapore';

import express from 'express';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Readable, pipeline } from 'node:stream';
import { WebSocketServer } from 'ws';
import * as state from './src/state.js';
import { route } from './src/router.js';
import { readUserCorpus } from './src/context.js';
import * as scheduler from './src/scheduler.js';
import * as config from './src/config.js';
import { allowed, isLocal } from './src/guard.js';
import { lyricsFor } from './src/lyrics.js';
import * as sources from './src/sources/index.js';
import * as ncm from './src/sources/ncm.js';
import { localDay } from './src/time.js';
import { APP_ROOT, DATA_DIR } from './src/paths.js';
import pkg from './package.json' with { type: 'json' };

state.init();

// 首次启动从 user/*.example.* 复制出 user/*.*（如果还没有）
(function bootstrapUserCorpus() {
  const examples = path.join(APP_ROOT, 'user');
  const userDir = path.join(DATA_DIR, 'user');
  if (!fs.existsSync(examples)) return;
  fs.mkdirSync(userDir, { recursive: true });
  for (const f of fs.readdirSync(examples)) {
    if (!f.includes('.example.')) continue;
    const real = f.replace('.example.', '.');
    const realPath = path.join(userDir, real);
    if (!fs.existsSync(realPath)) {
      fs.copyFileSync(path.join(examples, f), realPath);
      console.log(`[init] created user/${real} from example`);
    }
  }
})();

const app = express();
app.use((req, res, next) => {
  if (allowed(req)) return next();
  res.status(403).json({ error: '拒绝：请求来自别的网站' });
});
app.use(express.json({ limit: '256kb' }));
app.use(express.static(path.join(APP_ROOT, 'public'), { extensions: ['html'] }));

// 给界面看的歌单不带「youtube:」；找歌和 DJ 的记忆用原样的
const forDisplay = result => (Array.isArray(result?.play)
  ? { ...result, play: result.play.map(p => sources.parseQuery(p).query) }
  : result);

app.post('/api/chat', async (req, res) => {
  const { message } = req.body ?? {};
  if (!message || typeof message !== 'string') return res.status(400).json({ error: 'message required' });

  // id 让客户端识别「HTTP 响应」和「WS 广播」是同一条，指令不会执行两遍
  const id = randomUUID();
  const onSay = say => broadcast({ type: 'say', id, say }); // DJ 写到哪，界面显示到哪
  try {
    const result = { id, ...await route(message, { onSay }) };
    if (result.kind === 'music' && result.autoplay && result.hits.length) {
      result.queue = enqueueNext(result.query, result.hits[0]);
      result.playId = result.hits[0].id;
    } else if (result.kind === 'music' && result.hits.length) {
      await pending?.done;
      result.queue = enqueueLast(result.query, result.hits);
    }
    if (result.kind === 'claude') { // 指令和搜歌不是对话，记下来会把真正的对话挤出 DJ 的记忆
      state.addMessage('user', message);
      state.addMessage('assistant', JSON.stringify(result));
    }
    const shown = forDisplay(result);
    broadcast({ type: 'chat', result: shown });
    res.json(shown);
    if (result.kind === 'claude' && result.play.length) {
      (result.add ? appendAndBroadcast : resolveAndBroadcastQueue)(result.play);
    }
  } catch (e) {
    console.error('[chat]', e);
    onSay(null); // 收回写了一半的话
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/now', (_req, res) => {
  res.json(state.getPref('now_playing'));
});

// 客户端真正开始播一首歌时上报：更新「现在在播」，并记入播放历史（DJ 的记忆）
app.post('/api/plays', (req, res) => {
  const { id, name, artists, source = 'ncm' } = req.body ?? {};
  if (!id || typeof name !== 'string' || !name) {
    return res.status(400).json({ error: 'id and name required' });
  }
  if (!Object.hasOwn(sources.all, source)) return res.status(400).json({ error: 'unknown source' });
  const artist = Array.isArray(artists) ? artists.join(' / ') : '';
  const track = { id, title: name, artist, source };
  state.addPlay({ song_id: String(id), title: name, artist, source });
  state.setPref('now_playing', track);
  broadcast({ type: 'now', track });
  res.json({ ok: true });
});

app.get('/api/next', (_req, res) => {
  res.json(getQueue());
});

app.get('/api/taste', (_req, res) => {
  res.json(readUserCorpus());
});

app.get('/api/plan/today', (_req, res) => {
  res.json(state.getPlan(localDay()));
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, app: 'claudio', version: pkg.version, uptime: process.uptime(), windows: clients.size, notice });
});

// ---- 更新：只有 exe 会更新自己，从源码运行时没有 updater ----
const updateStatus = () => updater?.status() ?? { phase: 'unsupported' };
app.get('/api/update', (_req, res) => {
  res.json(updateStatus());
});
app.post('/api/update', (_req, res) => {
  updater?.check(); // 要下载几十 MB，不等它；进度用 GET 看
  res.json(updateStatus());
});

// ---- 设置 / 音乐来源 ----
app.get('/api/settings', (_req, res) => {
  res.json({ settings: config.view(), ready: sources.active().map(s => s.id) });
});

app.put('/api/settings', (req, res) => {
  // claudeBin 会被当成程序执行，只有坐在这台电脑前的人能改
  if (!isLocal(req)) {
    return res.status(403).json({ error: '设置只能在运行 Claudio 的电脑上改' });
  }
  try {
    config.update(req.body);
    res.json({ settings: config.view(), ready: sources.active().map(s => s.id) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.use('/api/youtube', sources.all.youtube.router);
app.use('/api/spotify', sources.all.spotify.router);

// ---- NCM ----
app.get('/api/ncm/status', async (_req, res) => {
  try { res.json(await ncm.status()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// 登录：拿 QR
app.post('/api/ncm/login/qr', async (_req, res) => {
  try {
    const { unikey } = await ncm.loginQrKey();
    if (!unikey) return res.status(502).json({ error: 'failed to get unikey' });
    const { qrimg } = await ncm.loginQrCreate(unikey);
    res.json({ key: unikey, qrimg });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 登录：轮询状态。803 成功时落库并返回 profile
app.get('/api/ncm/login/check', async (req, res) => {
  const key = req.query.key;
  if (!key) return res.status(400).json({ error: 'key required' });
  try {
    const r = await ncm.loginQrCheck(String(key));
    if (r.code === 803 && r.cookie) {
      ncm.setCookie(r.cookie);
      const s = await ncm.status().catch(() => ({})); // 已经登录成功了，只是没拿到昵称
      return res.json({ code: 803, message: r.message, profile: s.profile ?? null });
    }
    res.json({ code: r.code, message: r.message });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/ncm/logout', async (_req, res) => {
  try { await ncm.logout(); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/ncm/song/:id', async (req, res) => {
  try { res.json(await ncm.songUrl(req.params.id)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// 音频流代理：替浏览器去 NCM CDN 拿原始流，加 Referer 绕防盗链，原样透传 Range
app.get('/api/ncm/stream/:id', async (req, res) => {
  const id = req.params.id;
  let info;
  try {
    info = await ncm.songUrl(id);
  } catch (e) {
    return res.status(502).json({ error: `songUrl failed: ${e.message}` });
  }
  if (!info.url) {
    return res.status(404).json({
      error: 'no playable url',
      hint: 'song is VIP/region-locked or unavailable; try NCM_COOKIE',
      info,
    });
  }

  const range = req.headers.range;
  let upstream;
  try {
    upstream = await fetch(info.url, {
      headers: {
        Referer: 'https://music.163.com/',
        'User-Agent': 'Mozilla/5.0',
        ...(range ? { Range: range } : {}),
      },
    });
  } catch (e) {
    return res.status(502).json({ error: `upstream fetch failed: ${e.message}` });
  }
  if (!upstream.ok && upstream.status !== 206) {
    return res.status(upstream.status).json({ error: `upstream ${upstream.status}` });
  }

  res.status(upstream.status);
  for (const h of ['content-type', 'content-length', 'accept-ranges', 'content-range', 'last-modified']) {
    const v = upstream.headers.get(h);
    if (v) res.setHeader(h, v);
  }
  res.setHeader('Cache-Control', 'public, max-age=3600');

  if (!upstream.body) return res.end();
  // pipeline 而不是 pipe：上游中途断开时要接住错误（否则整个进程崩），
  // 客户端离开时也要关掉上游
  pipeline(Readable.fromWeb(upstream.body), res, err => {
    if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
      console.error(`[stream] ${id} interrupted: ${err.message}`);
    }
  });
});

// 正在放的歌的歌词：{ synced, lines }，没有就是空的 lines
app.get('/api/lyrics', async (req, res) => {
  const { source, id, name = '', artist = [], duration } = req.query;
  if (!['ncm', 'spotify'].includes(source) || !id) return res.status(400).json({ error: 'source (ncm / spotify) and id required' });
  try {
    res.json(await lyricsFor({ source, id: String(id), name: String(name), artists: [artist].flat().map(String), duration: Number(duration) || 0 }));
  } catch (e) {
    console.error(`[lyrics] ${id}: ${e.message}`);
    res.status(502).json({ error: e.message });
  }
});

// 队列里这个 YouTube 视频放不了：换成同一首歌的另一个视频，位置不变
app.post('/api/queue/replace', async (req, res) => {
  const { youtube } = sources.all;
  const item = getQueue().find(s => s.id === req.body?.id);
  if (item?.source !== 'youtube') return res.status(404).json({ error: 'not a YouTube song in the queue' });
  try {
    youtube.block(item.id);
    const wanted = item.wanted ?? youtube.wantedSong(item); // 换过一次后标题就不是原来的了，所以记着
    const other = await youtube.another(wanted, new Set(getQueue().map(s => s.id)));
    const queue = getQueue(); // 找的时候队列可能变了
    const at = queue.findIndex(s => s.id === item.id);
    if (!other || at < 0) return res.status(404).json({ error: '没有别的视频可以换' });
    const next = queue.with(at, { ...item, ...other, wanted });
    queueEdited(next);
    res.json({ id: other.id, queue: next });
  } catch (e) {
    console.error(`[replace] ${item.id}: ${e.message}`);
    res.status(502).json({ error: e.message });
  }
});

// edited：在原来的列表上改，不是换了一份新歌单。added：刚加的，removed：刚删的那首的 id
function queueEdited(items, { added, removed } = {}) {
  setQueue(items);
  broadcast({ type: 'queue', items, edited: true, added, removed });
}

app.post('/api/queue/add', async (req, res) => {
  const { query } = req.body ?? {};
  if (typeof query !== 'string' || !query.trim()) return res.status(400).json({ error: 'query required' });
  const song = await sources.resolve(query); // 查不成也不会 throw
  if (song.status !== 'matched') return res.status(404).json({ error: song.error ?? `没找到「${song.query}」` });
  await pending?.done;
  if (getQueue().some(s => s.id === song.id)) return res.status(409).json({ error: `「${song.name}」已经在播放列表里了` });
  const queue = enqueueLast(song.query, [song]);
  queueEdited(queue);
  res.json({ song, queue });
});

// 没找到的歌没有 id，用当时搜的那句话认
app.post('/api/queue/remove', (req, res) => {
  const queue = getQueue();
  const at = queue.findIndex(s => (s.id ?? s.query) === req.body?.id);
  if (at < 0) return res.status(404).json({ error: 'not in the queue' });
  queueEdited(queue.toSpliced(at, 1), { removed: queue[at].id });
  res.json({ ok: true });
});

// 手动解析 + 广播队列（既是调试入口，也允许外部直接喂 queue）
app.post('/api/queue/resolve', async (req, res) => {
  const { queries } = req.body ?? {};
  if (!Array.isArray(queries)) return res.status(400).json({ error: 'queries[] required' });
  try {
    const items = await sources.resolveMany(queries);
    state.setPref('queue', items);
    broadcast({ type: 'queue', items });
    res.json({ items });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/scheduler', (_req, res) => {
  res.json(scheduler.status());
});

app.post('/api/scheduler/fire/:name', async (req, res) => {
  try {
    const ev = await scheduler.fire(req.params.name);
    res.json(ev);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// 日历 webhook — Feishu / Apple Calendar / 任何外部源都可以 POST 到这里
// TODO: 加签名校验（HMAC 或共享 secret），目前假设 LAN-only
app.post('/api/hook/calendar', async (req, res) => {
  const event = req.body;
  if (!event || typeof event !== 'object' || !event.title) {
    return res.status(400).json({ error: 'event with title required' });
  }
  try {
    const ev = await scheduler.calendarHook(event);
    res.json(ev);
  } catch (e) {
    console.error('[hook/calendar]', e);
    res.status(500).json({ error: e.message });
  }
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/stream', verifyClient: ({ req }) => allowed(req) });
const clients = new Set();
let updater = null; // 桌面启动器给的 { check, status }
let notice = null; // 桌面版要告诉用户的话（新版本装好了）；后开的窗口也要看到

wss.on('connection', ws => {
  clients.add(ws);
  ws.on('error', () => {}); // 对方发来坏数据：ws 会断开它，没人接这个事件的话整个进程会退出
  ws.send(JSON.stringify({ type: 'hello', ts: Date.now(), notice }));
  ws.on('close', () => clients.delete(ws));
});

function broadcast(msg) {
  const s = JSON.stringify(msg);
  for (const ws of clients) {
    if (ws.readyState === 1) ws.send(s);
  }
}

function setNotice(text) {
  notice = text;
  broadcast({ type: 'notice', text });
}

scheduler.start({ onTick: async ev => {
  // 到点了自己推荐的歌接在末尾，不打断正在听的，也不换掉用户排的列表。早上的开场只在列表空着时才直接放
  const add = ev.kind === 'mood-check' || (ev.kind !== 'calendar-hook' && getQueue().length > 0);
  broadcast({ type: 'tick', ev: { ...ev, result: ev.result && { ...forDisplay(ev.result), add } } });
  if (ev.result?.play?.length) (add ? appendAndBroadcast : resolveAndBroadcastQueue)(ev.result.play);
}});
// ---- 播放列表 ----
// DJ 的新歌单要找几秒。这期间列表是 pending.asked（只有刚点的歌），旧列表还在硬盘上，关掉程序也不会丢
let pending = null; // { asked, done }
const getQueue = () => pending?.asked ?? state.getPref('queue') ?? [];
function setQueue(items) {
  if (pending) pending.asked = items;
  else state.setPref('queue', items);
}

// 把点播的歌插到正在播的那首后面，返回新队列。已在队列里就不重复插。
function enqueueNext(query, song) {
  const queue = getQueue();
  if (queue.some(s => s.id === song.id)) return queue;
  const currentId = state.getPref('now_playing')?.id;
  const at = queue.findIndex(s => s.id === currentId) + 1; // 没在播 → 0，插最前
  const next = queue.toSpliced(at, 0, { query, ...song, status: 'matched' });
  setQueue(next);
  return next;
}

// 搜到的歌接在队列末尾，不打断正在放的
function enqueueLast(query, songs) {
  const queue = getQueue();
  const fresh = songs.filter(song => !queue.some(s => s.id === song.id));
  const next = [...queue, ...fresh.map(song => ({ query, ...song, status: 'matched' }))];
  setQueue(next);
  return next;
}

// 换成一份新歌单
function resolveAndBroadcastQueue(queries) {
  const mine = pending = { asked: [] };
  mine.done = sources.resolveMany(queries).then(items => {
    if (pending !== mine) return pending?.done; // 找的时候又来了一份新歌单，以新的为准
    pending = null;
    const queue = [...mine.asked.filter(a => !items.some(s => s.id === a.id)), ...items];
    setQueue(queue);
    broadcast({ type: 'queue', items: queue });
  }).catch(e => {
    if (pending === mine) pending = null;
    console.error('[resolveQueue]', e);
  });
}

// 接在末尾，不打断正在放的
async function appendAndBroadcast(queries) {
  try {
    const found = await sources.resolveMany(queries);
    await pending?.done;
    const queue = getQueue();
    const added = found.filter(s => !s.id || !queue.some(q => q.id === s.id));
    queueEdited([...queue, ...added], { added });
  } catch (e) {
    console.error('[appendQueue]', e);
  }
}

const PORT = process.env.PORT ?? 8080;
server.listen(PORT, process.env.HOST, () => {
  console.log(`Claudio listening on http://localhost:${PORT}`);
});

const shutdown = () => {
  console.log('\nshutting down...');
  scheduler.stop();
  server.close(() => process.exit(0));
  // close() 会一直等现有连接；播放器的 WS 和音频流不会自己断
  for (const ws of clients) ws.terminate();
  server.closeAllConnections();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// 桌面版启动器（desktop/launcher.js）靠它们知道窗口还在不在、怎么收尾
const setUpdater = u => { updater = u; };

export { server, clients, shutdown, setNotice, setUpdater };
