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
    return;
  }
  if (msg.type === 'chat' && msg.result) {
    renderResult(msg.result);
    return;
  }
  if (msg.type === 'now') {
    renderNow(msg.track);
    return;
  }
  if (msg.type === 'queue') {
    renderQueue(msg.items ?? []);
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
      renderResult({ kind: 'claude', ...ev.result });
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
}

function appendUser(text) {
  const el = document.createElement('div');
  el.className = 'msg user';
  el.textContent = text;
  log.appendChild(el);
  log.scrollTop = log.scrollHeight;
}

// 返回是否真的有声音可放（没有 TTS 引擎时为 false）
async function maybeSpeak(text, hasPicks) {
  if (!text || !text.trim()) return false;
  try {
    const r = await fetch('/api/say', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    const out = await r.json();
    if (!out.url) return false;
    const audio = $('#audio');
    const then = hasPicks ? 'queue' : interruptedSong(); // 换 src 之前记下进度
    audio.src = out.url;
    _source = { kind: 'say', then };
    audio.play().catch(() => { /* autoplay blocked outside user gesture */ });
    return true;
  } catch { return false; }
}

// 播报，然后接上 DJ 选的歌（播报放完由 ended 事件接；没声音就直接接）
async function speakThenPlay({ say, play }) {
  const hasPicks = play?.length > 0;
  const spoke = await maybeSpeak(say, hasPicks);
  if (!spoke && hasPicks) startQueue();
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
    runCommand(result.action);
    el.textContent = `→ ${result.action === 'mute' && !_audio.muted ? 'unmute' : result.action}`;
  } else if (result.kind === 'music') {
    const hits = (result.hits || [])
      .map(h => `<li>${escape(h.name)} - ${escape((h.artists || []).join(' / '))}</li>`).join('');
    const outcome = result.error ? `搜索失败: ${escape(result.error)}` : '没找到';
    el.innerHTML = `
      <div>🎵 搜索 <b>${escape(result.query)}</b></div>
      ${hits ? `<ol class="play">${hits}</ol>` : `<div>${outcome}</div>`}
    `;
  } else if (result.kind === 'claude') {
    const say = escape(result.say || '(无)');
    const plays = (result.play || []).map(s => `<li>${escape(s)}</li>`).join('');
    const reason = result.reason ? `<div class="reason">why: ${escape(result.reason)}</div>` : '';
    el.innerHTML = `
      <div>${say}</div>
      ${plays ? `<ol class="play">${plays}</ol>` : ''}
      ${reason}
    `;
  } else if (result.error) {
    el.classList.replace('dj', 'sys');
    el.textContent = `error: ${result.error}`;
  } else {
    el.textContent = JSON.stringify(result);
  }

  log.appendChild(el);
  log.scrollTop = log.scrollHeight;

  if (result.kind === 'music' && result.playId) {
    renderQueue(result.queue);
    playQueueIdx(_playlist.findIndex(x => x.id === result.playId));
  }
  if (result.kind === 'claude') {
    if (result.play?.length) renderQueue(result.play);
    speakThenPlay(result);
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
//   _source = { kind: 'say', then }          — 当前正在放 TTS，放完接 then：
//               'queue'                         DJ 选了新歌，从头放队列
//               { id, time, playing, … }        没选新歌，回到被打断的那首
//               null                            本来就没在放，安静
//             { kind: 'queue', idx: N }      — 当前正在放队列第 N 首
//             null                            — 空闲
// audio.ended 事件触发 advance()：
//   say -> then
//   queue[i] -> queue[i+1]（到末尾就停）
// audio.error 触发 skipUnplayable()：跳到下一首能放的
let _playlist = [];
let _source = null;
let _resolving = false;       // 队列还在解析成网易云歌曲
let _startWhenReady = false;  // 解析完就从第一首开始放
let _reported = false;        // 当前这首是否已上报 /api/plays
let _wantsSound = false;      // 用户想听着（没暂停）。加载失败时浏览器会把 audio.paused 改成 true，不能靠它
let _step = 1;                // 放不了时往哪边跳：1 往后，-1 往前（上一首）

function renderNow(track) {
  if (!track || !track.title) {
    $('#now-title').textContent = '—';
    return;
  }
  $('#now-title').textContent = track.artist
    ? `${track.title} — ${track.artist}`
    : track.title;
}

function setPlayerState(s) {
  const stateEl = $('#player-state');
  if (stateEl) stateEl.textContent = s;
  // is-idle 同时决定播放键的图标和落日条纹动不动（见 style.css）
  const idle = s === 'IDLE' || s === 'PAUSED';
  document.body.classList.toggle('is-playing', !idle);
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

function renderResolvedQueue(items) {
  _playlist = items.filter(x => x.status === 'matched');
  _resolving = false;
  const ol = $('#queue');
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
        <span class="name">${escape(item.name)}</span>
        <span class="artists">${escape((item.artists || []).join(', '))}</span>
      `;
      li.title = '点击播放';
      li.addEventListener('click', () => playQueueIdx(idx));
    } else {
      li.innerHTML = `
        <span class="idx">${num}</span>
        <span class="name muted">${escape(item.query)}</span>
        <span class="artists" style="color:var(--err)">${item.status === 'error' ? '搜索失败' : '未匹配'}</span>
      `;
    }
    ol.appendChild(li);
  }
  markCurrentInQueue();
  if (_startWhenReady) startQueue();
}

// 从头放队列；还没解析完就等 renderResolvedQueue 来接
function startQueue() {
  _startWhenReady = _resolving;
  if (!_resolving) playQueueIdx(0);
}

// 播报要占用 <audio>，先记下正在放的歌。连着播报时沿用上一段记下的。
function interruptedSong() {
  if (_source?.kind === 'say') return _source.then;
  const song = _source?.kind === 'queue' && _playlist[_source.idx];
  if (!song) return null;
  return { id: song.id, time: _audio.currentTime, playing: !_audio.paused, reported: _reported };
}

function goIdle() {
  _source = null;
  _audio.pause();
  _audio.removeAttribute('src'); // 让 ▶ 从队列开始，而不是重放刚才那段
  setPlayerState('IDLE');
  markCurrentInQueue();
}

function afterSpeech(then) {
  if (then === 'queue') return startQueue();
  const idx = then ? _playlist.findIndex(x => x.id === then.id) : -1;
  if (idx < 0) { // 本来就没在放，或者播报期间队列换掉了
    goIdle();
    if (then?.playing) startQueue();
    return;
  }
  loadQueueIdx(idx);
  _audio.currentTime = then.time;
  _reported = then.reported;
  if (then.playing) startAudio();
}

// 当前这首在队列里的位置；播报时算被打断的那首；没有则 -1
function currentIdx() {
  if (_source?.kind === 'queue') return _source.idx;
  const id = _source?.then?.id;
  return id ? _playlist.findIndex(x => x.id === id) : -1;
}

function markCurrentInQueue() {
  const lis = $$('.queue li');
  lis.forEach((li, i) => {
    const num = String(i + 1).padStart(2, '0');
    const idxEl = li.querySelector('.idx');
    if (!idxEl) return;
    const isCurrent = _source?.kind === 'queue'
      && li.classList.contains('matched')
      && Number(li.dataset.idx) === _source.idx;
    li.classList.toggle('current', isCurrent);
    idxEl.textContent = isCurrent ? '▶' : num;
  });
}

// 当前这首加载失败（VIP / 地区限制 / 断流）：跳过。暂停中就只换歌，不出声。
function skipUnplayable() {
  const { idx } = _source;
  appendSys(`跳过「${_playlist[idx]?.name ?? '?'}」：放不了（VIP、地区限制或网络问题）`);
  if (idx + _step < 0) _step = 1; // 前面没有了，掉头
  if (idx + _step >= _playlist.length) return goIdle();
  loadQueueIdx(idx + _step);
  if (_wantsSound) startAudio();
}

function playQueueIdx(idx, step = 1) {
  _step = step;
  _startWhenReady = false;
  if (idx < 0 || idx >= _playlist.length) {
    _source = null;
    markCurrentInQueue();
    return;
  }
  loadQueueIdx(idx);
  startAudio();
}

function startAudio() {
  _audio.play().catch(e => {
    // 切歌打断、加载失败（由 error 事件处理）都不用报
    if (e.name === 'AbortError' || e.name === 'NotSupportedError') return;
    appendSys(`play failed: ${e.message}`);
  });
}

function loadQueueIdx(idx) {
  const item = _playlist[idx];
  const src = `/api/ncm/stream/${item.id}`;
  const audio = $('#audio');
  audio.src = src;
  _source = { kind: 'queue', idx };
  _reported = false;
  renderNow({ title: item.name, artist: (item.artists || []).join(' / ') });
  markCurrentInQueue();
}

// 播放历史是 DJ 的记忆。每首只报一次，暂停再继续不算新的。
function reportPlay() {
  if (_source?.kind !== 'queue' || _reported) return;
  const song = _playlist[_source.idx];
  if (!song) return;
  _reported = true;
  fetch('/api/plays', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: song.id, name: song.name, artists: song.artists }),
  }).catch(() => {});
}

// ---- audio element wiring ----
const _audio = $('#audio');
_audio.volume = 0.8;

_audio.addEventListener('ended', () => {
  if (!_source) { setPlayerState('IDLE'); return; }
  if (_source.kind === 'say') {
    afterSpeech(_source.then);
  } else if (_source.kind === 'queue') {
    playQueueIdx(_source.idx + 1);
  }
});

_audio.addEventListener('error', () => {
  if (_source?.kind === 'say') afterSpeech(_source.then);
  else if (_source?.kind === 'queue') skipUnplayable();
});

_audio.addEventListener('playing', reportPlay);
_audio.addEventListener('play',  () => {
  _wantsSound = true;
  setPlayerState('PLAYING');
});
_audio.addEventListener('pause', () => {
  _wantsSound = false;
  setPlayerState(_audio.currentTime > 0 && _audio.currentTime < _audio.duration ? 'PAUSED' : 'IDLE');
});

_audio.addEventListener('timeupdate', () => {
  $('#cur-time').textContent = fmtTime(_audio.currentTime);
  const ratio = _audio.duration ? _audio.currentTime / _audio.duration : 0;
  $('#progress-fill').style.width = `${(ratio * 100).toFixed(2)}%`;
});
_audio.addEventListener('loadedmetadata', () => {
  $('#dur-time').textContent = fmtTime(_audio.duration);
});

// transport — 按钮和聊天指令（下一首 / 暂停 / …）走同一套
const TRANSPORT = {
  play() {
    if (!_audio.paused) return;
    if (_audio.src) _audio.play().catch(() => {});
    else if (_playlist.length) playQueueIdx(0);
  },
  pause() {
    _startWhenReady = false;
    _audio.pause();
  },
  prev() {
    if (currentIdx() > 0) playQueueIdx(currentIdx() - 1, -1);
  },
  next() {
    if (_playlist.length) playQueueIdx(currentIdx() + 1);
  },
  mute() { _audio.muted = !_audio.muted; },
};

function runCommand(action) { TRANSPORT[action]?.(); }

$('#btn-play').addEventListener('click', () => runCommand(_audio.paused ? 'play' : 'pause'));
$('#btn-prev').addEventListener('click', () => runCommand('prev'));
$('#btn-next').addEventListener('click', () => runCommand('next'));
$('#btn-stop').addEventListener('click', () => {
  _startWhenReady = false;
  _audio.pause();
  _audio.currentTime = 0;
  _source = null;
  setPlayerState('IDLE');
  markCurrentInQueue();
});

// seek
$('#progress-bar').addEventListener('click', e => {
  if (!_audio.duration) return;
  const rect = e.currentTarget.getBoundingClientRect();
  const ratio = (e.clientX - rect.left) / rect.width;
  _audio.currentTime = Math.max(0, Math.min(_audio.duration, ratio * _audio.duration));
});

// volume
$('#vol').addEventListener('input', e => {
  _audio.muted = false;
  _audio.volume = Math.max(0, Math.min(1, Number(e.target.value) / 100));
});

setPlayerState('IDLE');

async function loadNow() {
  try {
    const [now, next] = await Promise.all([
      fetch('/api/now').then(r => r.json()),
      fetch('/api/next').then(r => r.json()),
    ]);
    if (now) renderNow(now);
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

// ---- settings view ----
async function loadSettings() {
  $('#set-server').textContent = location.origin;
  $('#set-ws').textContent = ws?.readyState === 1 ? 'open' : 'closed';
  try {
    const h = await fetch('/api/health').then(r => r.json());
    $('#set-uptime').textContent = `${Math.round(h.uptime)}s`;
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

// ---- service worker ----
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

// ---- boot ----
connectWS();
loadNow();
setInterval(loadNow, 10_000); // 10s prefetch heartbeat (per blueprint)
