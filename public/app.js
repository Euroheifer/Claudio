// Claudio PWA client

const $ = sel => document.querySelector(sel);
const $$ = sel => Array.from(document.querySelectorAll(sel));
const escape = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;' }[c]));

function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) return '0:00';
  sec = Math.floor(sec);
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

// ---- big clock ----
function tickClock() {
  const now = new Date();
  $('#clock-time').textContent = now.toLocaleTimeString('en-GB', {
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
  $('#clock-day').textContent = now.toLocaleDateString('en-US', { weekday: 'long' });
  $('#clock-date').textContent = now.toLocaleDateString('en-GB', {
    day: '2-digit', month: 'short', year: 'numeric',
  }).toUpperCase();
}
tickClock();
setInterval(tickClock, 1000);

// ---- view switching ----
$$('.tab').forEach(tab => {
  tab.addEventListener('click', () => {
    const target = tab.dataset.view;
    $$('.tab').forEach(t => t.classList.toggle('active', t === tab));
    $$('.view').forEach(v => v.classList.toggle('active', v.dataset.view === target));
    updateDock();
    if (target === 'profile') loadProfile();
    if (target === 'settings') loadSettings();
  });
});

// ---- WebSocket ----
let ws = null;
let reconnectMs = 1000;

function setStatus(state) { $('#status').dataset.state = state; $('#status').textContent = state; }

function connectWS() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/stream`);
  setStatus('connecting');
  ws.addEventListener('open', () => { setStatus('open'); reconnectMs = 1000; });
  ws.addEventListener('close', () => {
    setStatus('closed');
    setTimeout(connectWS, reconnectMs);
    reconnectMs = Math.min(reconnectMs * 2, 15000);
  });
  ws.addEventListener('error', () => { try { ws.close(); } catch {} });
  ws.addEventListener('message', ev => {
    let msg; try { msg = JSON.parse(ev.data); } catch { return; }
    handleEvent(msg);
  });
}

function handleEvent(msg) {
  if (msg.type === 'hello') {
    appendSys('connected');
    showNotice(msg.notice);
    return;
  }
  if (msg.type === 'notice') {
    showNotice(msg.text);
    return;
  }
  if (msg.type === 'chat' && msg.result) {
    renderResult(msg.result);
    return;
  }
  if (msg.type === 'say') {
    renderWriting(msg);
    return;
  }
  if (msg.type === 'now') {
    showServerNow(msg.track);
    return;
  }
  if (msg.type === 'queue') {
    const at = msg.removed && msg.removed === _source?.song.id ? _source.idx : -1; // 先记下，重画后就没了
    renderQueue(msg.items ?? []);
    if (at >= 0) currentRemoved(at);
    if (msg.edited) return;
    const failed = (msg.items ?? []).filter(x => x.status === 'error');
    if (failed.length) appendSys(`${failed.length} 首歌没查成: ${failed[0].error}`);
    return;
  }
  if (msg.type === 'tick') {
    const ev = msg.ev ?? {};
    if (ev.error) {
      appendSys(`[${ev.kind}] error: ${ev.error}`);
    } else if (ev.result) {
      appendSys(`[scheduler · ${ev.kind}]`);
      renderResult({ kind: 'claude', later: ev.kind === 'mood-check', ...ev.result });
    }
    return;
  }
}

// ---- chat ----
const log = $('#chat-log');
const form = $('#chat-form');
const input = $('#chat-input');

function appendSys(text) {
  const el = document.createElement('div');
  el.className = 'msg sys';
  el.textContent = text;
  log.appendChild(el);
  log.scrollTop = log.scrollHeight;
  return el;
}

let _notice = null; // 重连时会再收到一遍，同一句只说一次
function showNotice(text) {
  if (!text || text === _notice) return;
  _notice = text;
  appendSys(text);
}

function appendUser(text) {
  const el = document.createElement('div');
  el.className = 'msg user';
  el.textContent = text;
  log.appendChild(el);
  log.scrollTop = log.scrollHeight;
}

// DJ 正在写的话：id → 气泡。写完换成 renderResult 画的那个
const _writing = new Map();
function renderWriting({ id, say }) {
  if (_seenResults.has(id)) return;
  let el = _writing.get(id);
  if (say === null) { // 出错了，原因由 HTTP 响应说
    el?.remove();
    _writing.delete(id);
    return;
  }
  if (!el) {
    el = document.createElement('div');
    el.className = 'msg dj is-writing';
    el.setAttribute('aria-busy', 'true'); // 读屏等写完再念
    log.appendChild(el);
    _writing.set(id, el);
  }
  el.textContent = say;
  log.scrollTop = log.scrollHeight;
}

const _seenResults = new Set();

function renderResult(result) {
  // 同一条结果 HTTP 响应和 WS 广播都会送到，只处理先到的
  if (result.id) {
    if (_seenResults.has(result.id)) return;
    _seenResults.add(result.id);
  }

  const el = document.createElement('div');
  el.className = 'msg dj';

  if (result.kind === 'cmd') {
    if (_speaker) runCommand(result.action);
    el.textContent = `→ ${result.action === 'mute' && !_muted ? 'unmute' : result.action}`;
  } else if (result.kind === 'music') {
    const hits = (result.hits || [])
      .map(h => `<li>${escape(h.name)} - ${escape((h.artists || []).join(' / '))} ${sourceTag(h)}</li>`).join('');
    const outcome = result.error ? `搜索失败: ${escape(result.error)}` : '没找到';
    el.innerHTML = `
      <div>🎵 搜索 <b>${escape(result.query)}</b></div>
      ${hits ? `<ol class="play">${hits}</ol>` : `<div>${outcome}</div>`}
      ${hits && !result.playId ? '<div class="reason">已加到播放列表末尾</div>' : ''}
    `;
  } else if (result.kind === 'claude') {
    const say = escape(result.say || '(无)');
    const plays = (result.play || []).map(s => `<li>${escape(s)}</li>`).join('');
    const reason = result.reason ? `<div class="reason">why: ${escape(result.reason)}</div>` : '';
    el.innerHTML = `
      <div>${say}</div>
      ${plays ? `<ol class="play">${plays}</ol>` : ''}
      ${plays && result.later ? '<div class="reason">会加到播放列表末尾</div>' : ''}
      ${reason}
    `;
  } else if (result.error) {
    el.classList.replace('dj', 'sys');
    const steps = result.error.includes('\n'); // 分步骤的说明，命令要单独成行
    el.classList.toggle('steps', steps);
    el.textContent = steps ? result.error : `error: ${result.error}`;
  } else {
    el.textContent = JSON.stringify(result);
  }

  const writing = _writing.get(result.id);
  _writing.delete(result.id);
  if (writing) writing.replaceWith(el);
  else log.appendChild(el);
  log.scrollTop = log.scrollHeight;

  if (result.kind === 'music' && result.queue) renderQueue(result.queue);
  if (result.kind === 'music' && result.playId) {
    if (!_speaker) return;
    _down.clear(); // 用户点名要听，再试一次
    playQueueIdx(_playlist.findIndex(x => x.id === result.playId));
  }
  if (result.kind === 'claude' && result.play?.length && !result.later) {
    renderQueue(result.play);
    if (_speaker) startQueue();
  }
}

form.addEventListener('submit', async e => {
  e.preventDefault();
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  appendUser(text);
  const btn = form.querySelector('button');
  btn.disabled = true;
  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: text }),
    });
    const json = await res.json();
    renderResult(json);
  } catch (err) {
    renderResult({ error: err.message });
  } finally {
    btn.disabled = false;
    input.focus();
  }
});

// ---- now / queue / 播放链 ----
//
// 播放链路状态机：
//   _source = { idx: N, song } — 当前正在放队列第 N 首（队列可能随后换掉，所以记下歌本身）
//             null           — 空闲
// 声音从 _engine 出（见 engines.js），同一时刻只有它能响。它的事件推动状态机：
//   ended   queue[i] -> queue[i+1]（到末尾就停）
//   error   skipUnplayable()：跳到下一首能放的
// 其它引擎迟到的事件一律不理
const audio = new Engines.AudioEngine($('#audio'));
const ENGINE = {
  ncm: audio,
  youtube: new Engines.YouTubeEngine($('#screen')),
  spotify: new Engines.SpotifyEngine(),
};
const ENGINES = Object.values(ENGINE);
const SOURCE_LABEL = { ncm: '网易云', youtube: 'YouTube', spotify: 'Spotify' };
const sourceOf = track => track.source ?? 'ncm';

let _engine = audio;
let _playlist = [];
let _source = null;
let _resolving = false;       // 队列还在解析成具体的歌
let _startWhenReady = false;  // 解析完就从第一首开始放
let _reported = false;        // 当前这首是否已上报 /api/plays
let _wantsSound = false;      // 用户想听着（没暂停）。加载要时间，也会失败，不能看播放器自己的状态
let _step = 1;                // 放不了时往哪边跳：1 往后，-1 往前（上一首）
let _lastId = null;           // 停下之前的那首，▶ 从它开始
const _down = new Set();      // 整个放不了的来源（比如 Spotify 没有 Premium），队列里它的歌直接略过

const TRACK_URL = {
  youtube: id => `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`,
  spotify: id => `https://open.spotify.com/track/${encodeURIComponent(id)}`,
};

function sourceTag(track) {
  return `<span class="src">${escape(SOURCE_LABEL[sourceOf(track)])}</span>`;
}

function renderNow(track) {
  const link = $('#now-link');
  const url = TRACK_URL[track?.source]?.(String(track.id).split(':').pop());
  link.hidden = !url;
  if (url) {
    link.href = url;
    link.textContent = `在 ${SOURCE_LABEL[track.source]} 打开`;
  }
  if (!track || !track.title) {
    $('#now-title').textContent = '—';
    return;
  }
  $('#now-title').textContent = track.artist
    ? `${track.title} — ${track.artist}`
    : track.title;
}

// 服务端记的是最近真正放出来的歌。自己手上有歌时以自己的为准，
// 不然加载慢一点，标题就会跳回上一首
function showServerNow(track) {
  if (!_source) renderNow(track);
}

function setPlayerState(s) {
  const stateEl = $('#player-state');
  if (stateEl) stateEl.textContent = s;
  // is-idle 同时决定播放键的图标和落日条纹动不动（见 style.css）
  const idle = s === 'IDLE' || s === 'PAUSED';
  document.body.classList.toggle('is-playing', s === 'PLAYING');
  $('.player')?.classList.toggle('is-idle', idle);
  $('#btn-play').setAttribute('aria-label', idle ? '播放' : '暂停');
}

// renderQueue 兼容两种形状：未 resolve 的字符串数组（来自 claude 立刻返回的 play[]）
// 和已 resolve 的对象数组（来自 WS / /api/next）
function renderQueue(items) {
  if (!Array.isArray(items)) items = [];
  const looksResolved = items.length > 0 && typeof items[0] === 'object' && items[0] !== null;
  if (looksResolved) {
    renderResolvedQueue(items);
  } else {
    renderRawQueue(items);
  }
}

function renderRawQueue(items) {
  const ol = $('#queue');
  ol.innerHTML = '';
  _playlist = [];
  _shownQueue = null;
  _resolving = items.length > 0;
  $('#queue-count').textContent = `${items.length} TRACK${items.length === 1 ? '' : 'S'}`;
  for (const [i, item] of items.entries()) {
    const num = String(i + 1).padStart(2, '0');
    const li = document.createElement('li');
    li.innerHTML = `
      <span class="idx">${num}</span>
      <span class="name muted">${escape(item)}</span>
      <span class="artists muted">resolving…</span>
    `;
    ol.appendChild(li);
  }
}

let _shownQueue = null; // 每 10 秒会拉一次队列，没变就不重画，免得键盘焦点丢了
function renderResolvedQueue(items) {
  const key = JSON.stringify(items);
  if (key === _shownQueue) return;
  _shownQueue = key;
  _playlist = items.filter(x => x.status === 'matched');
  _resolving = false;
  // 队列换了，正在放的这首可能挪了位置，也可能不在里面了（-1，放完从头开始）
  if (_source) _source.idx = _playlist.findIndex(x => x.id === _source.song.id);
  const ol = $('#queue');
  const focused = [...ol.querySelectorAll('.del')].indexOf(document.activeElement); // 用键盘连着删时，焦点别丢
  ol.innerHTML = '';
  $('#queue-count').textContent = `${items.length} TRACK${items.length === 1 ? '' : 'S'}`;
  for (const [i, item] of items.entries()) {
    const num = String(i + 1).padStart(2, '0');
    const li = document.createElement('li');
    if (item.status === 'matched') {
      li.className = 'matched';
      const idx = _playlist.findIndex(x => x.id === item.id);
      li.dataset.idx = idx;
      li.innerHTML = `
        <span class="idx">${num}</span>
        <button type="button" class="name">${escape(item.name)}</button>
        <span class="artists">${escape((item.artists || []).join(', '))}</span>
        ${sourceTag(item)}
      `;
      li.title = '点击播放';
      li.addEventListener('click', () => {
        _down.clear(); // 用户点名要听，再试一次
        becomeSpeaker();
        playQueueIdx(idx);
      });
    } else {
      li.innerHTML = `
        <span class="idx">${num}</span>
        <span class="name muted">${escape(item.query)}</span>
        <span class="artists" style="color:var(--err)">${item.status === 'error' ? '搜索失败' : '未匹配'}</span>
      `;
    }
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'del';
    del.textContent = '×';
    del.title = '从播放列表删除';
    del.setAttribute('aria-label', `删除「${item.name ?? item.query}」`);
    del.addEventListener('click', e => {
      e.stopPropagation(); // 点整行是播放
      editQueue('remove', { id: item.id ?? item.query });
    });
    li.appendChild(del);
    ol.appendChild(li);
  }
  if (focused >= 0) [...ol.querySelectorAll('.del')].at(Math.min(focused, items.length - 1))?.focus();
  markCurrentInQueue();
  if (_startWhenReady) startQueue();
}

// 结果由 WS 广播回来，所有窗口一起变
async function editQueue(action, body) {
  try {
    const r = await fetch(`/api/queue/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const out = await r.json();
    if (!r.ok) throw new Error(out.error);
    return out;
  } catch (e) {
    appendSys(`播放列表没改成：${e.message}`);
  }
}

$('#queue-add').addEventListener('submit', async e => {
  e.preventDefault();
  const [box, btn] = e.target.elements;
  const query = box.value.trim();
  if (!query || btn.disabled) return;
  btn.disabled = true;
  const added = await editQueue('add', { query });
  btn.disabled = false;
  if (!added) return;
  box.value = '';
  renderQueue(added.queue);
  $('#queue').scrollTop = $('#queue').scrollHeight;
  appendSys(`已加到播放列表末尾：${added.song.name} - ${added.song.artists.join(' / ')}`);
});

// 正在放的这首被删了：换成补上来的那首，暂停着就不出声
function currentRemoved(at) {
  if (_wantsSound) return playQueueIdx(at);
  if (at >= _playlist.length) return goIdle();
  loadQueueIdx(at);
  setPlayerState('PAUSED');
}

// 从头放队列；还没解析完就等 renderResolvedQueue 来接
function startQueue() {
  _startWhenReady = _resolving;
  if (_resolving) return;
  _down.clear();
  playQueueIdx(0);
}

function goIdle() {
  _lastId = null;
  _source = null;
  loadLyrics(null);
  _wantsSound = false;
  for (const e of ENGINES) e.stop();
  showScreen(false);
  setPlayerState('IDLE');
  markCurrentInQueue();
}

// 当前这首在队列里的位置；没有则 -1
const currentIdx = () => _source?.idx ?? -1;

function markCurrentInQueue() {
  const lis = $$('.queue li');
  lis.forEach((li, i) => {
    const num = String(i + 1).padStart(2, '0');
    const idxEl = li.querySelector('.idx');
    if (!idxEl) return;
    const isCurrent = _source
      && li.classList.contains('matched')
      && Number(li.dataset.idx) === _source.idx;
    li.classList.toggle('current', Boolean(isCurrent));
    li.setAttribute('aria-current', Boolean(isCurrent));
    idxEl.textContent = isCurrent ? '▶' : num;
  });
  showCurrentInQueue();
}

// 队列在自己的框里滚动时，让正在放的这首露出来。只动列表，不动整个页面
function showCurrentInQueue() {
  const ol = $('#queue');
  const li = ol.querySelector('.current');
  if (!li) return;
  const box = ol.getBoundingClientRect(), row = li.getBoundingClientRect();
  if (row.top < box.top || row.bottom > box.bottom) {
    ol.scrollTop += row.top - box.top - (box.height - row.height) / 2;
  }
}

// 从 idx 往 _step 方向找下一首，略过整个放不了的来源；没有就 -1
function nextPlayable(idx) {
  do {
    if (idx + _step < 0) _step = 1; // 前面没有了，掉头
    idx += _step;
    if (idx >= _playlist.length) return -1;
  } while (_down.has(sourceOf(_playlist[idx])));
  return idx;
}

// 当前这首放不了：说清原因，跳过。暂停中就只换歌，不出声。
// fatal：换一首也没用，只说一次，后面同来源的歌不再一首首试
function skipUnplayable({ message, fatal }) {
  const { idx, song } = _source;
  if (fatal) {
    _down.add(sourceOf(song));
    appendSys(`${SOURCE_LABEL[sourceOf(song)]} 的歌先跳过：${message}`);
  } else if (_swap) {
    _swap.line.textContent = `跳过「${_swap.from}」：试了 ${_swap.count + 1} 个视频，都放不了（${message}）`;
  } else {
    appendSys(`跳过「${song.name}」：${message}`);
  }
  const next = nextPlayable(idx);
  if (next < 0) {
    goIdle();
    if (fatal) _lastId = song.id; // 解决之后按 ▶ 从这首接着来
    return;
  }
  loadQueueIdx(next);
  if (_wantsSound) startEngine();
  else setPlayerState('PAUSED');
}

// YouTube 上同一首歌常有好几个视频，这个不让站外播放就换一个（网友上传的也算），一直换到能放为止。
// 封顶只是怕没完没了：试一个大约一两秒
const MAX_SWAPS = 20;
let _swap = null; // { count, from, line }：这首已经换过几次，原来叫什么，聊天框里说进度的那一行
async function trySwap(song) {
  const { count, from, line } = _swap ??= { count: 0, from: song.name, line: appendSys('') };
  if (count >= MAX_SWAPS) return false;
  line.textContent = `「${from}」的视频不能在这里放，正在换第 ${count + 1} 个…`;
  if (_wantsSound) setPlayerState('LOADING');
  const found = await fetch('/api/queue/replace', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: song.id }),
  }).then(r => (r.ok ? r.json() : null)).catch(() => null);
  if (_source?.song !== song) return true; // 等的时候已经换歌或停下了
  if (!found) return false;
  renderQueue(found.queue);
  loadQueueIdx(_playlist.findIndex(x => x.id === found.id));
  _swap = { count: count + 1, from, line };
  if (_wantsSound) startEngine();
  else setPlayerState('PAUSED');
  return true;
}

function playQueueIdx(idx, step = 1) {
  _step = step;
  _startWhenReady = false;
  if (_down.has(sourceOf(_playlist[idx] ?? {}))) idx = nextPlayable(idx);
  if (idx < 0 || idx >= _playlist.length) return goIdle();
  loadQueueIdx(idx);
  startEngine();
}

function startEngine() {
  _wantsSound = true;
  setPlayerState('LOADING');
  _engine.play();
}

function loadQueueIdx(idx) {
  const item = _playlist[idx];
  _engine = ENGINE[sourceOf(item)];
  for (const e of ENGINES) if (e !== _engine) e.stop();
  _source = { idx, song: item };
  _reported = false;
  _swap = null;
  showScreen(sourceOf(item) === 'youtube'); // 先露出画面，再开始放
  _engine.load(item);
  renderNow({ ...item, title: item.name, artist: (item.artists || []).join(' / ') });
  loadLyrics(item);
  renderTime();
  markCurrentInQueue();
}

// 播放历史是 DJ 的记忆。每首只报一次，暂停再继续不算新的。
function reportPlay() {
  if (!_source || _reported) return;
  const { song } = _source;
  _reported = true;
  fetch('/api/plays', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: song.id, name: song.name, artists: song.artists, source: sourceOf(song) }),
  }).catch(() => {});
}

// ---- 引擎事件 ----
function onEngine(type, fn) {
  for (const e of ENGINES) e.addEventListener(type, ev => { if (e === _engine) fn(ev.detail); });
}

onEngine('playing', () => {
  if (_swap && !_reported) _swap.line.textContent = `「${_swap.from}」的视频不能在这里放，换成了「${_source.song.name}」`;
  _wantsSound = true;
  setPlayerState('PLAYING');
  reportPlay();
});
// 轮不到它的时候自己响了（比如切歌后又点了 YouTube 画面）：按回去
for (const e of ENGINES) e.addEventListener('playing', () => { if (e !== _engine) e.pause(); });

onEngine('paused', () => {
  if (!_source) return;
  _wantsSound = false;
  setPlayerState('PAUSED');
});

onEngine('ended', () => {
  if (_startWhenReady) goIdle(); // DJ 的新歌单还在找，找到就从头放
  else if (_source) playQueueIdx(_source.idx + 1);
});

onEngine('error', async detail => {
  if (!_source) return;
  const { song } = _source;
  if (sourceOf(song) === 'youtube' && !detail.fatal && await trySwap(song)) return;
  if (_source?.song === song) skipUnplayable(detail);
});

onEngine('blocked', () => {
  _wantsSound = false;
  setPlayerState('PAUSED');
  appendSys('浏览器拦住了自动播放，点一下 ▶');
});

onEngine('time', renderTime);
onEngine('time', () => followLyrics());

// ---- 进度 ----
function songDuration() {
  return _engine.duration || (_source?.song.duration ?? 0) / 1000; // 还没加载好时用搜索结果里的
}

function renderTime() {
  const dur = songDuration();
  const pos = _engine.position;
  const ratio = dur ? Math.min(1, pos / dur) : 0;
  $('#cur-time').textContent = fmtTime(pos);
  $('#dur-time').textContent = fmtTime(dur);
  $('#progress-fill').style.width = `${(ratio * 100).toFixed(2)}%`;
  const bar = $('#progress-bar');
  bar.setAttribute('aria-valuenow', Math.round(ratio * 100));
  bar.setAttribute('aria-valuetext', `${fmtTime(pos)} / ${fmtTime(dur)}`);
}

function seekTo(sec) {
  const dur = songDuration();
  if (!_source || !dur) return;
  _engine.seek(Math.max(0, Math.min(dur, sec)));
  renderTime();
  followLyrics(); // 暂停着也要跟过去
}

$('#progress-bar').addEventListener('click', e => {
  const rect = e.currentTarget.getBoundingClientRect();
  seekTo((e.clientX - rect.left) / rect.width * songDuration());
});
$('#progress-bar').addEventListener('keydown', e => {
  const by = { ArrowLeft: -5, ArrowDown: -5, ArrowRight: 5, ArrowUp: 5 }[e.key];
  if (!by) return;
  e.preventDefault();
  seekTo(_engine.position + by);
});

// ---- 歌词：和队列共用一张卡，两个按钮切换 ----
// 有歌词就默认显示歌词；YouTube 有画面，和找不到歌词的歌一样只显示队列
let _lyrics = null;        // { track, synced, lines }；lines 是 null 表示还在找
let _wantsLyrics = localStorage.getItem('panel') !== 'queue';
let _lyricLine = -1;       // 唱到第几句
let _lyricCentred = false; // 这句已经带到中间了
let _lyricsHeldUntil = 0;  // 用户自己在翻歌词，先别拽回去

function showPanel() {
  const tab = $('#show-lyrics');
  // 还在找的时候保持原样，免得没有歌词的歌闪一下
  if (!_lyrics) tab.hidden = true;
  else if (_lyrics.lines) tab.hidden = false;
  const lyrics = !tab.hidden && _wantsLyrics;
  tab.setAttribute('aria-pressed', lyrics);
  $('#show-queue').setAttribute('aria-pressed', !lyrics);
  $('#show-queue').disabled = tab.hidden; // 只有队列时没什么可切的，就是个标题
  $('#lyrics').hidden = !lyrics;
  $('#queue').hidden = lyrics;
  if (lyrics) centreLyrics();
  else showCurrentInQueue();
}

for (const [id, wants] of [['#show-queue', false], ['#show-lyrics', true]]) {
  $(id).addEventListener('click', () => {
    _wantsLyrics = wants;
    localStorage.setItem('panel', wants ? 'lyrics' : 'queue');
    showPanel();
  });
}

async function loadLyrics(track) {
  if (track && _lyrics?.track.id === track.id) return;
  const mine = _lyrics = track && sourceOf(track) !== 'youtube' ? { track, lines: null } : null;
  renderLyrics();
  if (!mine) return;
  const query = new URLSearchParams({ source: sourceOf(track), id: track.id, name: track.name, duration: track.duration ?? 0 });
  for (const a of track.artists ?? []) query.append('artist', a);
  const found = await fetch(`/api/lyrics?${query}`, { signal: AbortSignal.timeout(20_000) })
    .then(r => (r.ok ? r.json() : null)).catch(() => null);
  if (_lyrics !== mine) return; // 已经换歌了
  if (found?.lines.length) Object.assign(mine, found);
  else _lyrics = null; // 没查成也算没有，下次放到这首再查
  renderLyrics();
}

function renderLyrics() {
  const box = $('#lyrics');
  const { synced = false, lines } = _lyrics ?? {};
  _lyricLine = -1;
  box.replaceChildren(...(lines ?? [{ text: '正在找歌词…' }]).map(({ t, text, translation }) => {
    const line = document.createElement(synced ? 'button' : 'p');
    line.className = 'lyrics__line';
    line.textContent = text;
    if (translation) {
      const small = document.createElement('small');
      small.textContent = translation;
      line.append(small);
    }
    if (synced) {
      line.type = 'button';
      line.addEventListener('click', () => { _lyricsHeldUntil = 0; seekTo(t); });
    }
    return line;
  }));
  box.classList.toggle('is-synced', synced);
  showPanel();
}

// 高亮唱到的那句，并把它带到中间
function followLyrics(jump = false) {
  if (!_lyrics?.synced) return;
  const box = $('#lyrics');
  const now = _lyrics.lines.findLastIndex(l => l.t <= _engine.position + 0.2);
  if (now !== _lyricLine) {
    for (const [i, on] of [[_lyricLine, false], [now, true]]) {
      box.children[i]?.classList.toggle('current', on);
      box.children[i]?.setAttribute('aria-current', on);
    }
    _lyricLine = now;
    _lyricCentred = false;
  }
  if (_lyricCentred || box.hidden || Date.now() < _lyricsHeldUntil) return;
  _lyricCentred = true;
  const line = box.children[now];
  const top = line ? line.offsetTop - (box.clientHeight - line.offsetHeight) / 2 : 0;
  if (jump || matchMedia('(prefers-reduced-motion: reduce)').matches) box.scrollTop = top;
  else glideLyrics(top);
}

// 自己一帧帧滚，不用 scroll-behavior: smooth：它滚到一半时，用户的滚轮会被吃掉（实测）
let _lyricGlide = 0;
function glideLyrics(to) {
  const box = $('#lyrics');
  const from = box.scrollTop, start = performance.now();
  cancelAnimationFrame(_lyricGlide);
  const step = () => {
    const left = 1 - Math.min(1, (performance.now() - start) / 400);
    box.scrollTop = to + (from - to) * left ** 3;
    if (left) _lyricGlide = requestAnimationFrame(step);
  };
  _lyricGlide = requestAnimationFrame(step);
}

// 刚露出来：直接跳到位，不从头滚一遍
function centreLyrics() {
  cancelAnimationFrame(_lyricGlide);
  _lyricsHeldUntil = 0;
  _lyricCentred = false;
  $('#lyrics').scrollTop = 0;
  followLyrics(true);
}

// 用户动手翻，就停 4 秒不跟。拖滚动条、手机上松手后的惯性只有 scroll 事件，接着往后延
function holdLyrics() {
  cancelAnimationFrame(_lyricGlide);
  _lyricsHeldUntil = Date.now() + 4000;
  _lyricCentred = false;
}
for (const type of ['wheel', 'touchmove', 'pointerdown', 'keydown']) $('#lyrics').addEventListener(type, holdLyrics, { passive: true });
$('#lyrics').addEventListener('scroll', () => { if (Date.now() < _lyricsHeldUntil) holdLyrics(); });

// ---- 音量：所有引擎一起改，换来源时音量不跳 ----
let _volume = 0.8;
let _muted = false;
function applyVolume() { for (const e of ENGINES) e.setVolume(_volume, _muted); }
applyVolume();

$('#vol').addEventListener('input', e => {
  _muted = false;
  _volume = Math.max(0, Math.min(1, Number(e.target.value) / 100));
  applyVolume();
});

// ---- YouTube 画面 ----
// 条款要求播放时画面一直看得见，所以切到别的页、或者把它滚出屏幕时，
// 整个播放器缩成一块浮在顶栏下面，而不是藏起来继续响。
// iframe 在 DOM 里一挪就会重新加载，所以只改样式，不搬节点
function showScreen(on) {
  document.body.classList.toggle('has-video', on);
  updateDock();
}

function updateDock() {
  const slot = $('.player-slot');
  const video = document.body.classList.contains('has-video');
  const away = !$('.view[data-view="player"]').classList.contains('active');
  const scrolledOff = slot.getBoundingClientRect().top < $('.tabs').offsetHeight - 14;
  const dock = video && (away || scrolledOff);
  if (dock === document.body.classList.contains('is-docked')) return;
  slot.style.height = dock ? `${slot.offsetHeight}px` : ''; // 占住原来的位置，页面不跳
  document.body.classList.toggle('is-docked', dock);
}
addEventListener('scroll', updateDock, { passive: true });
addEventListener('resize', updateDock);

// transport — 按钮和聊天指令（下一首 / 暂停 / …）走同一套
const TRANSPORT = {
  play() {
    if (_wantsSound) return;
    if (_source) return startEngine();
    if (!_playlist.length) return;
    _down.clear();
    playQueueIdx(Math.max(0, _playlist.findIndex(x => x.id === _lastId)));
  },
  pause() {
    _startWhenReady = false;
    if (!_source) return;
    _wantsSound = false;
    _engine.pause();
    setPlayerState('PAUSED');
  },
  prev() {
    if (currentIdx() > 0) playQueueIdx(currentIdx() - 1, -1);
  },
  next() {
    if (_playlist.length) playQueueIdx(currentIdx() + 1);
  },
  mute() {
    _muted = !_muted;
    applyVolume();
  },
};

function runCommand(action) { TRANSPORT[action]?.(); }

// ---- 同一个浏览器里开了几个窗口时，只有一个出声 ----
// 出声的那个拿着锁；其它窗口照样能聊天，指令由它执行。它关掉后，下一个自动接上。
// 在别的窗口点播放，就把锁抢过去。（手机经局域网打开时没有 locks，各放各的）
let _speaker = !navigator.locks;

function waitToSpeak(options = {}) {
  navigator.locks.request('claudio-speaker', options, () => {
    _speaker = true;
    return new Promise(() => {}); // 一直拿着，直到窗口关掉或被抢走
  }).catch(() => {
    _speaker = false;
    TRANSPORT.pause();
    waitToSpeak();
  });
}

function becomeSpeaker() {
  if (_speaker) return;
  _speaker = true;
  waitToSpeak({ steal: true });
}

if (navigator.locks) {
  waitToSpeak();
  setTimeout(() => {
    if (!_speaker) appendSys('另一个 Claudio 窗口在负责出声；在这里点播放，就换到这个窗口');
  }, 500);
}

$('#btn-play').addEventListener('click', () => {
  becomeSpeaker();
  runCommand(_wantsSound ? 'pause' : 'play');
});
$('#btn-prev').addEventListener('click', () => { becomeSpeaker(); runCommand('prev'); });
$('#btn-next').addEventListener('click', () => { becomeSpeaker(); runCommand('next'); });
$('#btn-stop').addEventListener('click', () => {
  _startWhenReady = false;
  const id = _source?.song.id;
  goIdle();
  _lastId = id;
});

setPlayerState('IDLE');

async function loadNow() {
  try {
    const [now, next] = await Promise.all([
      fetch('/api/now').then(r => r.json()),
      fetch('/api/next').then(r => r.json()),
    ]);
    if (now) showServerNow(now);
    // 解析期间服务端队列是空的，别把「resolving…」冲掉
    if (!_resolving || next?.length) renderQueue(Array.isArray(next) ? next : []);
  } catch {}
}

// ---- profile view ----
async function loadProfile() {
  try {
    const [taste, plan] = await Promise.all([
      fetch('/api/taste').then(r => r.json()),
      fetch('/api/plan/today').then(r => r.json()),
    ]);
    const host = $('#taste');
    host.innerHTML = '';
    for (const [name, body] of Object.entries(taste || {})) {
      const sec = document.createElement('section');
      sec.innerHTML = `<h3>${escape(name)}</h3><pre>${escape(body)}</pre>`;
      host.appendChild(sec);
    }
    if (!Object.keys(taste || {}).length) host.textContent = '(no corpus yet)';
    $('#plan').textContent = plan ? JSON.stringify(plan, null, 2) : 'none';
  } catch (e) {
    $('#taste').textContent = `error: ${e.message}`;
  }
}

// ---- 检查更新 ----
const UPDATE_TEXT = {
  checking: () => '正在检查…',
  latest: () => '已经是最新版',
  downloading: s => `发现新版本 ${s.version}，正在下载 ${s.percent}%`,
  installed: s => `新版本 ${s.version} 已装好，关掉窗口再打开就能用`,
  failed: s => s.error,
};
let _updateTimer = null;
async function showUpdate(method = 'GET') {
  clearTimeout(_updateTimer);
  if (method === 'POST') { // 一点就有反应
    $('#update-btn').disabled = true;
    $('#update-state').textContent = UPDATE_TEXT.checking();
  }
  let s;
  try {
    s = await fetch('/api/update', { method }).then(r => r.json());
  } catch {
    s = { phase: 'failed', error: '连不上 Claudio，重新打开试试' };
  }
  const busy = s.phase === 'checking' || s.phase === 'downloading';
  $('#update').hidden = s.phase === 'unsupported';
  $('#update-btn').disabled = busy;
  $('#update-state').textContent = UPDATE_TEXT[s.phase]?.(s) ?? '';
  clearTimeout(_updateTimer);
  if (busy) _updateTimer = setTimeout(showUpdate, 700);
}
$('#update-btn').addEventListener('click', () => showUpdate('POST'));

// ---- settings view ----
async function loadSettings() {
  loadSourceSettings();
  showUpdate();
  $('#set-server').textContent = location.origin;
  $('#set-ws').textContent = ws?.readyState === 1 ? 'open' : 'closed';
  try {
    const h = await fetch('/api/health').then(r => r.json());
    $('#set-uptime').textContent = `${Math.round(h.uptime)}s`;
    $('#set-version').textContent = `v${h.version}`;
  } catch {
    $('#set-uptime').textContent = '?';
  }
  refreshNCMLoginState();
}

// ---- NCM 登录 ----
let _ncmPoll = null;

async function refreshNCMLoginState() {
  const stateEl = $('#ncm-state');
  const loginBtn = $('#ncm-login-btn');
  const logoutBtn = $('#ncm-logout-btn');
  const qrWrap = $('#ncm-qr-wrap');
  qrWrap.hidden = true;
  stateEl.textContent = '查询中…';
  try {
    const s = await fetch('/api/ncm/status').then(r => r.json());
    if (s.loggedIn) {
      stateEl.innerHTML = `已登录 · <b>${escape(s.profile?.nickname ?? '?')}</b>`;
      loginBtn.hidden = true;
      logoutBtn.hidden = false;
    } else {
      stateEl.textContent = '未登录';
      loginBtn.hidden = false;
      logoutBtn.hidden = true;
    }
  } catch (e) {
    stateEl.textContent = `查询失败: ${e.message}`;
  }
}

$('#ncm-login-btn').addEventListener('click', startNCMLogin);
$('#ncm-logout-btn').addEventListener('click', async () => {
  $('#ncm-logout-btn').disabled = true;
  try { await fetch('/api/ncm/logout', { method: 'POST' }); }
  finally { $('#ncm-logout-btn').disabled = false; refreshNCMLoginState(); }
});

async function startNCMLogin() {
  const btn = $('#ncm-login-btn');
  btn.disabled = true;
  if (_ncmPoll) clearTimeout(_ncmPoll);
  try {
    const r = await fetch('/api/ncm/login/qr', { method: 'POST' }).then(r => r.json());
    if (!r.qrimg) throw new Error(r.error || 'no qr image');
    $('#ncm-qr').src = r.qrimg;
    $('#ncm-qr-status').textContent = '用网易云 APP 扫码';
    $('#ncm-qr-wrap').hidden = false;
    pollNCMLogin(r.key);
  } catch (e) {
    // 没有二维码可看，写到一直可见的状态行
    $('#ncm-qr-wrap').hidden = true;
    $('#ncm-state').textContent = `获取二维码失败: ${e.message}`;
  } finally {
    btn.disabled = false;
  }
}

async function pollNCMLogin(key) {
  try {
    const r = await fetch(`/api/ncm/login/check?key=${encodeURIComponent(key)}`).then(r => r.json());
    const status = $('#ncm-qr-status');
    if (r.code === 803) {
      status.textContent = `登录成功 · ${r.profile?.nickname ?? ''}`;
      setTimeout(() => { $('#ncm-qr-wrap').hidden = true; refreshNCMLoginState(); }, 1200);
      return;
    }
    if (r.code === 800) {
      status.innerHTML = '二维码已过期，<a href="#" id="ncm-retry">重新生成</a>';
      $('#ncm-retry')?.addEventListener('click', e => { e.preventDefault(); startNCMLogin(); });
      return;
    }
    if (r.code === 802) status.textContent = '请在手机上确认';
    else if (r.code === 801) status.textContent = '等待扫码';
    else status.textContent = r.error ? `查询失败: ${r.error}` : `状态码 ${r.code}`;
    _ncmPoll = setTimeout(() => pollNCMLogin(key), 2000);
  } catch (e) {
    $('#ncm-qr-status').textContent = `轮询失败: ${e.message}`;
  }
}

// ---- 音乐来源 / DJ 设置 ----
let _settings = null;  // GET /api/settings 的结果
let _spotify = null;   // GET /api/spotify/status 的结果

async function api(path, { method, body } = {}) {
  const r = await fetch(path, {
    method,
    ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const out = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(out.error ?? `服务返回错误 ${r.status}`);
  return out;
}

function note(el, text, isError = false) {
  el.textContent = text;
  el.classList.toggle('is-error', isError);
}

async function loadSourceSettings() {
  const msg = $('#sources-msg');
  try {
    renderSettings(await api('/api/settings'));
    note(msg, '');
  } catch (e) {
    note(msg, `读取设置失败: ${e.message}`, true);
  }
  refreshSpotify();
}

// 存好返回 true；失败把服务端的原因写在 msg 里
async function saveSettings(patch, msg, done = '已保存') {
  note(msg, '保存中…');
  try {
    renderSettings(await api('/api/settings', { method: 'PUT', body: patch }), patch);
    _down.clear(); // 设置变了，之前放不了的来源可以再试
    note(msg, done);
    return true;
  } catch (e) {
    if (_settings) renderSettings(_settings); // 开关拨回去
    note(msg, `没保存: ${e.message}`, true);
    return false;
  }
}

function renderSettings(data, saved = {}) {
  _settings = data;
  const { settings } = data;
  renderSources();
  for (const field of $$('[data-setting]')) {
    const value = settings[field.name];
    if (field.type === 'password') {
      field.placeholder = value.set ? `已设置 ${value.hint}` : '';
      $(`[data-clear="${field.name}"]`).hidden = !value.set;
    } else if (field.name in saved || field.value === (field.dataset.saved ?? '')) { // 正在改、还没存的不动它
      field.value = value;
    }
    if (field.type !== 'password') field.dataset.saved = value;
  }
}

// 启用的按优先级排在前面，关掉的放最后
function renderSources() {
  const on = _settings.settings.sources;
  const list = $('#sources');
  const focused = document.activeElement;
  const items = [...list.children];
  const rank = li => (on.includes(li.dataset.source) ? on.indexOf(li.dataset.source) : on.length);
  list.append(...items.sort((a, b) => rank(a) - rank(b)));
  for (const li of items) {
    const id = li.dataset.source;
    const enabled = on.includes(id);
    li.classList.toggle('is-off', !enabled);
    li.querySelector('[role="switch"]').checked = enabled;
    li.querySelector('[data-move="-1"]').disabled = !enabled || on[0] === id;
    li.querySelector('[data-move="1"]').disabled = !enabled || on.at(-1) === id;
    const state = li.querySelector('.source__state');
    state.textContent = enabled ? sourceState(id) : '已关闭';
    state.dataset.ok = _settings.ready.includes(id);
  }
  // 挪节点会丢焦点；按钮挪到头变灰了，就落到同一行另一个上
  if (list.contains(focused)) {
    const row = focused.closest('li');
    (focused.disabled ? row.querySelector('[data-move]:not(:disabled)') ?? row.querySelector('[role="switch"]') : focused).focus();
  }
}

function sourceState(id) {
  if (id === 'ncm') return '可用';
  if (id === 'youtube') return _settings.ready.includes(id) ? '可用' : '还没填 API key';
  if (!_spotify) return '查询中…';
  if (_spotify.error) return '用不了';
  if (!_spotify.configured) return '还没填 Client ID';
  if (!_spotify.connected) return '还没连接';
  return _spotify.user ? `已连接 · ${_spotify.user.name}` : '已连接';
}

$('#sources').addEventListener('change', e => {
  if (!e.target.matches('[role="switch"]')) return;
  const id = e.target.closest('li').dataset.source;
  const rest = _settings.settings.sources.filter(s => s !== id);
  saveSettings({ sources: e.target.checked ? [...rest, id] : rest }, $('#sources-msg'),
    `${SOURCE_LABEL[id]} 已${e.target.checked ? '打开' : '关闭'}`);
});

$('#sources').addEventListener('click', e => {
  const btn = e.target.closest('[data-move]');
  if (!btn) return;
  const id = btn.closest('li').dataset.source;
  const order = _settings.settings.sources.filter(s => s !== id);
  const at = _settings.settings.sources.indexOf(id) + Number(btn.dataset.move);
  saveSettings({ sources: order.toSpliced(at, 0, id) }, $('#sources-msg'), `${SOURCE_LABEL[id]} 现在排第 ${at + 1}`);
});

for (const form of $$('form.settings-form')) {
  const msg = form.querySelector('.form-msg');
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const patch = {};
    for (const f of form.querySelectorAll('[data-setting]')) {
      const value = f.value.trim();
      // 密钥只写不读：留空 = 不改
      if (f.type === 'password' ? value : value !== f.dataset.saved) patch[f.name] = value;
    }
    if (!Object.keys(patch).length) return note(msg, '没有改动');
    if (!await saveSettings(patch, msg)) return;
    for (const f of form.querySelectorAll('[type="password"]')) f.value = '';
    refreshSpotify();
  });
  form.addEventListener('click', async e => {
    const key = e.target.dataset.clear;
    if (!key || !await saveSettings({ [key]: '' }, msg, '已清除')) return;
    if (_settings.settings[key].set) note(msg, '已清除，现在用的是环境变量里的');
  });
}

// ---- Spotify 连接 ----
// 授权在另一个窗口完成，回调页在 127.0.0.1（Spotify 不认 localhost），
// 跟这个页面可能不同源，所以不靠窗口之间传话，只问服务端
const SPOTIFY_POLL = 2000;
const SPOTIFY_WAIT = 5 * 60_000;
let _spotifyPoll = null;

async function refreshSpotify() {
  const before = _spotify?.connected;
  try {
    _spotify = await api('/api/spotify/status');
  } catch (e) {
    _spotify = { error: e.message };
  }
  const { error, configured, connected, redirectUri } = _spotify;
  if (redirectUri) $('#spotify-redirect').value = redirectUri;
  $('#spotify-connect').hidden = !configured || connected;
  $('#spotify-logout').hidden = !connected;
  if (error) note($('#spotify-msg'), error, true);
  if (connected && !before) {
    clearTimeout(_spotifyPoll);
    _spotifyPoll = null;
    note($('#spotify-msg'), '');
    _down.delete('spotify');
  }
  // 连上或断开之后，「哪些来源能用」也变了
  if (Boolean(connected) !== Boolean(_settings?.ready.includes('spotify'))) {
    try { _settings = await api('/api/settings'); } catch { /* 下次打开再读 */ }
  }
  if (_settings) renderSources();
}

function waitForSpotify(until) {
  clearTimeout(_spotifyPoll);
  _spotifyPoll = setTimeout(async () => {
    _spotifyPoll = null;
    await refreshSpotify();
    if (_spotify.connected) return;
    if (Date.now() < until) waitForSpotify(until);
    else note($('#spotify-msg'), '没等到授权完成，再点一次连接试试', true);
  }, SPOTIFY_POLL);
}

$('#spotify-connect').addEventListener('click', () => {
  note($('#spotify-msg'), '在新窗口里登录并同意授权，完成后这里会自动更新');
  waitForSpotify(Date.now() + SPOTIFY_WAIT);
});

addEventListener('focus', () => { if (_spotifyPoll) refreshSpotify(); });

$('#spotify-logout').addEventListener('click', async e => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    await api('/api/spotify/logout', { method: 'POST' });
    note($('#spotify-msg'), '已断开');
  } catch (err) {
    note($('#spotify-msg'), `断开失败: ${err.message}`, true);
  } finally {
    btn.disabled = false;
    refreshSpotify();
  }
});

$('#spotify-copy').addEventListener('click', async () => {
  const field = $('#spotify-redirect');
  try {
    await navigator.clipboard.writeText(field.value);
    note($('#spotify-msg'), '已复制');
  } catch {
    field.select(); // 没有剪贴板权限，选中让用户自己复制
    note($('#spotify-msg'), '已选中，按 Ctrl+C 复制');
  }
});

// ---- service worker ----
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

// ---- boot ----
connectWS();
loadNow();
setInterval(loadNow, 10_000); // 10s prefetch heartbeat (per blueprint)
