// 在 jsdom 里跑真实的 public/app.js，连真实的测试 server。
// jsdom 不实现音频播放，所以只补 <audio> 的 play/pause/currentTime；
// YouTube / Spotify 的 SDK 换成下面两个假的，行为照着真的来：命令和事件都是异步的。
import fs from 'node:fs';
import { JSDOM } from 'jsdom';
import { waitFor } from './app.js';

const read = f => fs.readFileSync(new URL(`../../public/${f}`, import.meta.url), 'utf8');

// 假 SDK 整段塞进页面里跑（测试里用 eval，真浏览器里用 page.route），所以不能引用外面的东西。
// 测试通过 window.__yt / window.__spotify 控制它们。
function installYT() {
  const ctl = window.__yt = {
    bad: {},          // videoId → 错误码
    blocked: false,   // 浏览器拦自动播放
    silent: false,    // 命令石沉大海
    players: [],
    get sounding() { return this.players.some(p => p.state === 1); },
    get player() { return this.players.at(-1); },
  };
  // 真的靠 postMessage 来回，命令和事件都要过一会儿
  const post = fn => setTimeout(fn, 2);
  window.YT = { Player: class {
    constructor(el, { videoId, playerVars, events }) {
      this.events = events;
      this.frame = document.createElement('iframe');
      this.frame.title = 'YouTube video player';
      el.replaceWith(this.frame);
      Object.assign(this, { videoId, pos: playerVars.start ?? 0, state: 5, volume: 100, muted: false, commands: [] });
      ctl.players.push(this);
      setTimeout(() => events.onReady({ target: this }), 5);
    }
    set(state) { this.state = state; post(() => this.events.onStateChange({ data: state, target: this })); }
    command(name, fn) { this.commands.push(name); if (!ctl.silent) post(fn); }
    error(code) { post(() => this.events.onError({ data: code, target: this })); }
    start() {
      if (ctl.bad[this.videoId]) { this.set(-1); return this.error(ctl.bad[this.videoId]); }
      if (ctl.blocked) { this.set(-1); return post(() => this.events.onAutoplayBlocked()); }
      this.set(3);
      this.set(1);
    }
    loadVideoById({ videoId, startSeconds }) {
      this.command(`load ${videoId}@${startSeconds}`, () => {
        Object.assign(this, { videoId, pos: startSeconds });
        this.set(-1);
        this.start();
      });
    }
    cueVideoById({ videoId, startSeconds }) {
      this.command(`cue ${videoId}@${startSeconds}`, () => { Object.assign(this, { videoId, pos: startSeconds }); this.set(5); });
    }
    playVideo() { this.command('play', () => this.start()); }
    pauseVideo() { this.command('pause', () => { if (this.state === 1 || this.state === 3) this.set(2); }); }
    stopVideo() { this.command('stop', () => this.set(5)); }
    seekTo(sec) { this.command(`seek ${sec}`, () => { this.pos = sec; }); }
    getCurrentTime() { return this.pos; }
    getDuration() { return 200; }
    getPlayerState() { return this.state; }
    getVideoData() { return { video_id: this.videoId }; }
    setVolume(v) { this.volume = v; }
    mute() { this.muted = true; }
    unMute() { this.muted = false; }
  } };
  setTimeout(() => window.onYouTubeIframeAPIReady(), 5);
}

function installSpotify() {
  const ctl = window.__spotify = {
    initError: null,  // 连接时报的错误事件名，如 account_error
    players: [],
    puts: [],         // 收到过的 PUT /api/spotify/play
    get player() { return this.players.at(-1); },
    get sounding() { return this.players.some(p => p.state && !p.state.paused); },
    // 服务端替我们调 Spotify Web API 之后，SDK 这边发生的事
    play({ uri, positionMs }) {
      const { player } = this;
      const track = { uri, name: uri };
      player.put({ paused: true, loading: true, position: 0, track, previous: [] });
      setTimeout(() => {
        player.put({ paused: false, position: positionMs, track, previous: [] });
        player.put({ ...player.state });
      }, 5);
    },
  };
  window.Spotify = { Player: class {
    constructor({ getOAuthToken, volume }) {
      Object.assign(this, { getOAuthToken, volume, listeners: {}, state: null, commands: [] });
      ctl.players.push(this);
    }
    addListener(event, fn) { (this.listeners[event] ??= []).push(fn); return true; }
    emit(event, arg) { setTimeout(() => this.listeners[event]?.forEach(fn => fn(arg)), 2); }
    async connect() {
      await new Promise(r => this.getOAuthToken(r));
      if (ctl.initError) this.emit(ctl.initError, { message: 'nope' });
      else this.emit('ready', { device_id: `dev${ctl.players.length}` });
      return true;
    }
    disconnect() { this.commands.push('disconnect'); this.state = null; }
    snapshot() {
      const s = this.state;
      return s && {
        paused: s.paused, loading: Boolean(s.loading), position: s.position, duration: 200_000,
        track_window: { current_track: s.track, previous_tracks: s.previous, next_tracks: [] },
      };
    }
    put(state) { this.state = state; this.emit('player_state_changed', this.snapshot()); }
    // 真的放完时：同一首进了 previous_tracks，停在 0，而且会来好几遍
    finish() {
      const { track } = this.state;
      for (let i = 0; i < 3; i++) this.put({ paused: true, position: 0, track, previous: [track] });
    }
    async getCurrentState() { return this.snapshot(); }
    async pause() { this.commands.push('pause'); if (this.state && !this.state.paused) this.put({ ...this.state, paused: true }); }
    async resume() { this.commands.push('resume'); if (this.state?.paused) this.put({ ...this.state, paused: false }); }
    async seek(ms) { this.commands.push(`seek ${ms}`); if (this.state) this.put({ ...this.state, position: ms }); }
    async setVolume(v) { this.volume = v; }
    async activateElement() {}
  } };
  setTimeout(() => window.onSpotifyWebPlaybackSDKReady(), 5);
}

export const FAKE_SDK = {
  'https://www.youtube.com/iframe_api': `(${installYT})()`,
  'https://sdk.scdn.co/spotify-player.js': `(${installSpotify})()`,
};

// next: 顶替 /api/next 的队列（YouTube / Spotify 的歌不用真去搜）
// api: { 'PUT /api/spotify/play': (body, 查询参数) => ({ status, body }) } 顶替服务端接口
// sdk: 脚本地址 → false 表示加载不了
export async function openPlayer(t, app, { next, api = {}, sdk = {} } = {}) {
  const dom = new JSDOM(read('index.html'), { url: app.base + '/', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const { document } = window;
  t.after(() => window.close());

  window.AbortSignal = AbortSignal; // Node 的 fetch 不认 jsdom 的
  window.matchMedia = () => ({ matches: true }); // 当作用户关了动画：歌词直接跳到位
  const requests = [];
  window.fetch = async (u, o) => {
    const { pathname, searchParams } = new URL(u, app.base);
    const body = typeof o?.body === 'string' ? JSON.parse(o.body) : undefined;
    requests.push({ path: pathname, body });
    const fake = api[`${o?.method ?? 'GET'} ${pathname}`] ?? (pathname === '/api/next' && next && (() => ({ body: next })));
    if (!fake) return fetch(new URL(u, app.base), o);
    const out = await fake(body, searchParams);
    return Response.json(out.body ?? {}, { status: out.status ?? 200 });
  };
  // 页面插入 <script src> 时，像浏览器一样过一会儿才执行（或者报加载失败）
  new window.MutationObserver(records => {
    for (const el of records.flatMap(r => [...r.addedNodes]).filter(n => FAKE_SDK[n.src])) {
      requests.push({ path: el.src });
      setTimeout(() => {
        if (sdk[el.src] === false) el.dispatchEvent(new window.Event('error'));
        else window.eval(FAKE_SDK[el.src]);
      }, 5);
    }
  }).observe(document.head, { childList: true });
  const media = window.HTMLMediaElement.prototype;
  const wanted = new WeakMap();   // el -> 这次 play() 的令牌；没有就是 paused
  const sounding = new WeakSet(); // 真的出声了
  const position = new WeakMap();
  const halt = el => { wanted.delete(el); sounding.delete(el); };
  Object.defineProperty(media, 'paused', { get() { return !wanted.has(this); } });
  Object.defineProperty(media, 'currentTime', {
    get() { return position.get(this) ?? 0; },
    set(v) { position.set(this, v); },
  });
  // 和浏览器一样：换 src 就停下并回到开头
  const src = Object.getOwnPropertyDescriptor(media, 'src');
  Object.defineProperty(media, 'src', {
    ...src,
    set(v) { halt(this); position.delete(this); src.set.call(this, v); },
  });
  // Chromium 加载失败时 paused 变回 true：先发 error，过一会儿再发一个 pause（实测）
  const fail = el => {
    halt(el);
    el.dispatchEvent(new window.Event('error'));
    setTimeout(() => el.dispatchEvent(new window.Event('pause')));
  };
  // 真的去拉音频：拿不到就像浏览器那样发 error 事件并 reject
  media.play = async function () {
    const token = {};
    wanted.set(this, token);
    this.dispatchEvent(new window.Event('play'));
    const res = await window.fetch(this.src);
    await res.body?.cancel();
    if (wanted.get(this) !== token) throw new window.DOMException('interrupted', 'AbortError');
    if (!res.ok) {
      fail(this);
      throw new window.DOMException('no supported source', 'NotSupportedError');
    }
    sounding.add(this);
    this.dispatchEvent(new window.Event('playing'));
  };
  media.pause = function () {
    if (this.paused) return;
    halt(this);
    this.dispatchEvent(new window.Event('pause'));
  };

  window.eval(read('engines.js'));
  window.eval(read('app.js'));
  const $ = s => document.querySelector(s);
  await waitFor(() => $('#status').textContent === 'open', 'websocket');

  const audio = $('#audio');
  const p = {
    audio, window, document, requests,
    get yt() { return window.__yt?.player; },
    get spotify() { return window.__spotify; },
    // 正在出声的来源，任何时候都不该超过一个
    sounding: () => [sounding.has(audio) && 'audio', window.__yt?.sounding && 'youtube', window.__spotify?.sounding && 'spotify'].filter(Boolean),
    title: () => $('#now-title').textContent,
    queue: () => [...document.querySelectorAll('#queue .name')].map(e => e.textContent),
    chat: () => $('#chat-log').textContent,
    click: s => $(s).click(),
    // 用户看得见的文字；藏在 hidden 里的返回空
    visibleText: s => ($(s).closest('[hidden]') ? '' : $(s).textContent),
    queueText: () => $('#queue').textContent,
    finishTrack() { halt(audio); audio.dispatchEvent(new window.Event('ended')); },
    state: () => $('#player-state').textContent,
    failLoading: () => fail(audio),
    // 发一条消息并等到 HTTP 响应处理完
    async send(text) {
      $('#chat-input').value = text;
      $('#chat-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
      await waitFor(() => !$('#chat-form button').disabled, `reply to ${text}`);
    },
    async nowPlaying(name) {
      await waitFor(() => sounding.has(audio) && audio.src.includes('/stream/') && p.title().startsWith(name), `"${name}" to play (title: ${p.title()}, paused: ${audio.paused})`);
    },
  };
  return p;
}
