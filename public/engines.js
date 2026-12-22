// 播放引擎：<audio>、YouTube 官方播放器、Spotify SDK，对外是同一套接口。
//   load(track, { position })  换歌，不出声      play() / pause() / seek(秒)
//   stop()                     放弃这首，之后它的任何动静都不算数
//   position / duration（秒）  setVolume(0~1, 静音)
// 事件：playing  paused（不是我们要求的也会发，比如在 YouTube 画面里点了暂停）  time
//       ended    每首最多一次
//       blocked  浏览器不许自动播放，要用户再点一下
//       error    { message, fatal }；fatal = 整个来源都放不了，换一首也没用

const SCRIPT_TIMEOUT = 15_000;
const START_TIMEOUT = 20_000;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const failure = (message, fatal = false) => Object.assign(new Error(message), { fatal });

function within(ms, promise, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(failure(message, true)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// 放 YouTube 时，页面最底下出现过一行「null」（用户截图），把整页撑出滚动条。
// 我们自己的内容都在元素里，直接挂在 body 下的文字只会是外来的，清掉
new MutationObserver(records => {
  for (const n of records.flatMap(r => [...r.addedNodes])) {
    if (n.nodeType === Node.TEXT_NODE && n.parentNode === document.body) n.remove();
  }
}).observe(document.body, { childList: true });

// 两家的 SDK 都是加载完再调一个约定好名字的全局函数
function loadScript(src, readyCallback, name) {
  const el = document.createElement('script');
  const loaded = new Promise((resolve, reject) => {
    window[readyCallback] = resolve;
    el.onerror = () => reject(failure(`${name} 播放器加载不了，检查一下网络或代理`, true));
  });
  el.src = src;
  document.head.append(el);
  return within(SCRIPT_TIMEOUT, loaded, `${name} 播放器太久没加载出来，检查一下网络或代理`)
    .catch(e => { el.remove(); throw e; });
}

class Engine extends EventTarget {
  track = null;      // 每次 load 都是新对象，异步回来时用它认出「还是不是这一首」
  wanted = false;    // 我们想让它出声
  started = false;   // 这首真的出过声
  broken = false;    // 这首已经报过错
  sounding = false;
  volume = 0.8;
  muted = false;
  #ticker = null;
  #watchdog = null;

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  begin(track) {
    this.track = track && { ...track };
    this.wanted = this.started = this.broken = false;
    this.watch(null);
    this.setSounding(false);
  }

  setVolume(volume, muted) {
    this.volume = volume;
    this.muted = muted;
    this.applyVolume();
  }

  // SDK 不报进度，出声时自己定时发
  setSounding(on) {
    this.sounding = on;
    clearInterval(this.#ticker);
    if (on) this.#ticker = setInterval(() => this.tick(), 250);
  }
  tick() { this.emit('time'); }

  // 过了 ms 还没人取消就调 fn
  watch(fn, ms = START_TIMEOUT) {
    clearTimeout(this.#watchdog);
    if (fn) this.#watchdog = setTimeout(fn, ms);
  }

  fail({ message, fatal = false }) {
    if (this.broken) return;
    this.broken = true;
    this.wanted = false;
    this.watch(null);
    this.setSounding(false);
    this.emit('error', { message, fatal });
  }
}

// ---- <audio>：网易云 ----

async function whyNoSong(id) {
  try {
    const r = await fetch(`/api/ncm/song/${id}`, { signal: AbortSignal.timeout(5000) });
    const song = await r.json();
    if (!r.ok) return `网易云: ${song.error}`;
    return song.url ? '音频中断，或者格式打不开' : 'VIP 或地区限制';
  } catch {
    return '网络问题';
  }
}

class AudioEngine extends Engine {
  constructor(el) {
    super();
    this.el = el;
    el.addEventListener('playing', () => { this.watch(null); this.emit('playing'); });
    el.addEventListener('waiting', () => { if (!el.paused) this.#giveUpLater(); }); // 放到一半没数据了
    // 放完、加载失败时浏览器也会发 pause，不算暂停
    el.addEventListener('pause', () => { if (el.paused && !el.ended && !this.failing) this.emit('paused'); });
    el.addEventListener('ended', () => this.emit('ended'));
    el.addEventListener('timeupdate', () => this.emit('time'));
    el.addEventListener('loadedmetadata', () => this.emit('time'));
    el.addEventListener('error', () => this.#explain());
  }

  get position() { return this.el.currentTime; }
  get duration() { return this.el.duration || 0; }

  load(track, { position = 0 } = {}) {
    this.begin(track);
    this.failing = false;
    this.el.src = `/api/ncm/stream/${track.id}`;
    if (position) this.el.currentTime = position;
  }

  play() {
    const { track } = this;
    if (this.failing) return; // 正在查原因，马上就会跳过
    if (this.el.paused) this.#giveUpLater();
    this.el.play().catch(e => {
      // 切歌打断、加载失败（由 error 事件处理）都不用报
      if (this.track !== track || e.name === 'AbortError' || e.name === 'NotSupportedError') return;
      this.watch(null);
      if (e.name === 'NotAllowedError') this.emit('blocked');
      else this.fail(e);
    });
  }

  #giveUpLater() { this.watch(() => this.fail({ message: '网易云太久没有回应' })); }

  pause() { this.watch(null); this.el.pause(); }
  seek(sec) { this.el.currentTime = sec; }
  applyVolume() { this.el.volume = this.volume; this.el.muted = this.muted; }

  stop() {
    this.begin(null);
    this.el.pause();
    this.el.removeAttribute('src');
  }

  // 媒体错误不带原因，另外问一下服务端
  async #explain() {
    const { track } = this;
    if (!track || this.failing) return;
    this.failing = true;
    this.watch(null);
    const message = await whyNoSong(track.id);
    if (this.track === track) this.fail({ message });
  }
}

// ---- YouTube：官方 IFrame 播放器 ----

const YT_STATE = { ENDED: 0, PLAYING: 1, PAUSED: 2 };
const YT_ERRORS = {
  2: '视频地址不对',
  5: '播放器放不了这个视频',
  100: '视频已删除或设为私享',
  101: '作者不允许站外播放，或者有地区限制',
  150: '作者不允许站外播放，或者有地区限制',
  153: 'YouTube 认不出这个页面（缺少 Referer），所有视频都放不了',
};
const videoId = track => track.id.replace(/^youtube:/, '');

class YouTubeEngine extends Engine {
  #ready = null;     // 播放器只建一次，后面换视频都用它（手机上重建会丢掉自动播放许可）
  #player = null;
  #inPlayer = null;  // 已经交给播放器的那首
  #from = 0;
  #asked = false;    // 这首已经叫播放器放了
  #hold = false;     // 叫它放了，还没出声就按了暂停
  #alive = false;    // 交给播放器之后它有没有过反应

  // host 必须一直看得见、不能被挡住，这是 YouTube 的使用条款
  constructor(host) {
    super();
    this.host = host;
  }

  get position() { return this.started ? this.#player.getCurrentTime() : this.#from; }
  get duration() { return this.started ? this.#player.getDuration() : 0; }

  load(track, { position = 0 } = {}) {
    // 停着的时候又点了同一首：原地接着放，不重新加载（也就不会再来一遍广告）
    if (this.track?.id === track.id && this.started && !this.sounding && !this.broken) {
      if (Math.abs(this.position - position) > 1) this.seek(position);
      return;
    }
    this.begin(track);
    this.#from = position;
    this.#hold = this.#asked = false;
    // 紧接着就 play() 的话由它加载；没有的话（暂停中换歌）先把画面换过来
    const mine = this.track;
    queueMicrotask(() => {
      if (this.track !== mine || this.wanted || !this.#player) return;
      this.#inPlayer = mine;
      this.#player.cueVideoById({ videoId: videoId(mine), startSeconds: position });
    });
  }

  async play() {
    const { track } = this;
    if (!track || this.broken) return;
    this.wanted = true;
    this.#hold = false;
    try {
      this.#ready ??= this.#create(track);
      await this.#ready;
    } catch (e) {
      this.#ready = null; // 下次再试
      if (this.track === track) this.fail(e);
      return;
    }
    if (this.track !== track || !this.wanted) return;
    this.#alive = false;
    this.#asked = true;
    if (this.#inPlayer === track) {
      this.#player.playVideo();
    } else {
      this.#inPlayer = track;
      this.#player.loadVideoById({ videoId: videoId(track), startSeconds: this.#from });
    }
    // 只要有过反应就不算超时：前面可能在放广告
    if (!this.started) {
      this.watch(() => { if (!this.#alive) this.fail(failure('YouTube 一直没反应，检查一下网络或代理', true)); });
    }
  }

  pause() {
    this.wanted = false;
    this.watch(null);
    if (!this.track) return;
    if (!this.started && this.#asked) this.#hold = true; // 没叫它放过，就没有要拦的
    if (this.#inPlayer === this.track) this.#player?.pauseVideo();
  }

  stop() {
    const wasIn = this.#inPlayer;
    this.begin(null);
    this.#inPlayer = null;
    if (wasIn) this.#player?.stopVideo();
  }

  seek(sec) {
    if (this.started) return this.#player.seekTo(sec, true);
    this.#from = sec;
    // 已经按旧位置放进播放器了，按新位置再放一次
    if (!this.#player) this.#inPlayer = null;
    else if (this.#inPlayer === this.track) this.#player[this.wanted ? 'loadVideoById' : 'cueVideoById']({ videoId: videoId(this.track), startSeconds: sec });
  }

  applyVolume() {
    if (!this.#player) return;
    this.#player.setVolume(Math.round(this.volume * 100));
    if (this.muted) this.#player.mute();
    else this.#player.unMute();
  }

  async #create(track) {
    if (!window.YT?.Player) {
      await loadScript('https://www.youtube.com/iframe_api', 'onYouTubeIframeAPIReady', 'YouTube');
    }
    const slot = document.createElement('div');
    this.host.replaceChildren(slot); // YT 会把 slot 换成 iframe
    this.#inPlayer = track;
    let player;
    await within(SCRIPT_TIMEOUT, new Promise(resolve => {
      player = new window.YT.Player(slot, {
        width: '100%', height: '100%',
        videoId: videoId(track),
        playerVars: { playsinline: 1, rel: 0, start: Math.floor(this.#from), origin: location.origin },
        events: {
          onReady: resolve,
          onStateChange: e => this.#onState(e.data),
          onError: e => this.#onError(e.data),
          onAutoplayBlocked: () => this.#onBlocked(),
        },
      });
    }), 'YouTube 播放器打不开，检查一下网络或代理');
    this.#player = player;
    this.applyVolume();
  }

  // 换视频的瞬间，上一个视频的事件可能还在路上
  #fromOldVideo() {
    const id = this.#player.getVideoData?.()?.video_id;
    return Boolean(id) && id !== videoId(this.track);
  }

  #onState(state, checked = false) {
    const { track } = this;
    if (!track) {
      if (state === YT_STATE.PLAYING) this.#player?.stopVideo();
      return;
    }
    if (!this.#player || this.#inPlayer !== track || this.broken) return;
    if (!checked && this.#fromOldVideo()) {
      // 也可能只是编号更新得慢，过一会儿再看它是不是还这个状态
      setTimeout(() => {
        if (this.track === track && this.#player.getPlayerState() === state) this.#onState(state, true);
      }, 500);
      return;
    }
    this.#alive = true;
    if (state === YT_STATE.PLAYING) {
      if (this.#hold) {
        this.#hold = this.#asked = false;
        this.#player.pauseVideo();
        return;
      }
      this.wanted = this.started = true;
      this.watch(null);
      this.setSounding(true);
      this.emit('playing');
    } else if (state === YT_STATE.PAUSED) {
      this.#hold = this.#asked = false;
      if (!this.started) return;
      this.wanted = false;
      this.setSounding(false);
      this.emit('paused');
    } else if (state === YT_STATE.ENDED && this.started) {
      this.started = false;
      this.setSounding(false);
      this.emit('ended');
    }
  }

  #onError(code) {
    const { track } = this;
    if (!track || this.#inPlayer !== track) return;
    const report = () => this.fail(failure(YT_ERRORS[code] ?? `YouTube 错误 ${code}`, code === 153));
    if (!this.#player || !this.#fromOldVideo()) return report();
    // 看着像上一个视频的错误；如果新视频一直没动静，那就是它的
    this.#alive = false;
    setTimeout(() => { if (this.track === track && !this.#alive) report(); }, 1500);
  }

  #onBlocked() {
    if (!this.track || this.started) return;
    this.wanted = false;
    this.watch(null);
    this.emit('blocked');
  }
}

// ---- Spotify：Web Playback SDK 出声，选歌经服务端 ----

class SpotifyEngine extends Engine {
  #ready = null;        // 建好 SDK 播放器并连上
  #sdk = null;
  #deviceId = null;
  #onDevice = [];       // 在等 deviceId 的
  #attached = false;    // 这首已经在 SDK 里，可以直接 resume
  #starting = null;
  #lastPut = null;
  #versions = new Map(); // 点的 uri → 实际放的 uri：Spotify 会按地区换版本
  #heard = null;        // SDK 最近在放的 uri
  #before = null;       // 换歌前在放的 uri
  #hushUntil = 0;       // 见 #sdkPause
  #base = 0;            // 上次知道的进度（秒）和那时的时刻，中间靠推算
  #stamp = 0;
  #length = 0;

  get position() {
    if (!this.sounding) return this.#base;
    return Math.min(this.#base + (Date.now() - this.#stamp) / 1000, this.#length || Infinity);
  }
  get duration() { return this.#length; }

  load(track, { position = 0 } = {}) {
    // 同一首还在 SDK 里：跳过去就行。重新点一次的话，分不清哪些状态是旧的
    if (this.track?.id === track.id && this.#attached && this.started && !this.broken) {
      if (Math.abs(this.position - position) > 1) this.seek(position);
      this.#base = position;
      this.setSounding(false);
      const mine = this.track;
      queueMicrotask(() => { if (this.track === mine && !this.wanted) this.#sdkPause(); });
      this.wanted = false;
      return;
    }
    const wasSounding = this.sounding;
    this.begin(track);
    this.#attached = false;
    this.#before = this.#heard;
    this.#base = position;
    this.#length = (track.duration ?? 0) / 1000;
    const mine = this.track;
    queueMicrotask(() => { if (wasSounding && this.track === mine && !this.wanted) this.#sdkPause(); });
  }

  play() {
    if (!this.track || this.broken) return;
    this.wanted = true;
    this.#sdk?.activateElement().catch(() => {}); // 趁还在点击事件里，拿到出声的许可
    if (this.#attached) this.#resume();
    else this.#start();
  }

  pause() {
    if (this.sounding) this.#base = this.position;
    this.wanted = false;
    this.watch(null);
    this.setSounding(false);
    if (this.track) this.#sdkPause(); // 还没轮到这首时，响着的可能是上一首
  }

  stop() {
    const busy = this.started || this.#starting;
    this.begin(null);
    this.#attached = false;
    if (busy) this.#sdkPause();
  }

  seek(sec) {
    this.#base = sec;
    this.#stamp = Date.now();
    if (this.#attached) this.#sdk.seek(sec * 1000).catch(() => {});
  }

  applyVolume() {
    this.#sdk?.setVolume(this.muted ? 0 : this.volume).catch(() => {});
  }

  fail(e) {
    if (!this.broken) this.#sdkPause(); // 上一首可能还在响
    super.fail(e);
  }

  tick() {
    super.tick();
    // 偶尔收不到放完的状态：超过结尾太久就去问一下
    const past = this.#base + (Date.now() - this.#stamp) / 1000 - this.#length;
    if (this.#length && past > 2.5) this.#checkOverdue();
  }

  // ---- 连接 ----

  async #token() {
    const r = await fetch('/api/spotify/token').catch(() => { throw failure('连不上 Claudio 服务', true); });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(failure(body.error ?? `拿不到 Spotify 授权（${r.status}）`, true), { status: r.status });
    return body.accessToken;
  }

  // SDK 放着歌也会来要新 token，一时断网别把歌停了；没登录、不许用的话重试也没用
  async #tokenWithRetry() {
    for (const wait of [1000, 3000]) {
      try { return await this.#token(); }
      catch (e) { if (e.status < 500) throw e; }
      await sleep(wait);
    }
    return this.#token();
  }

  async #create() {
    await this.#token(); // 没连接的话，不用等 SDK 加载就知道
    if (!window.Spotify?.Player) {
      await loadScript('https://sdk.scdn.co/spotify-player.js', 'onSpotifyWebPlaybackSDKReady', 'Spotify');
    }
    const sdk = new window.Spotify.Player({
      name: 'Claudio',
      volume: this.muted ? 0 : this.volume,
      getOAuthToken: cb => { this.#tokenWithRetry().then(cb, e => this.#drop(sdk, e)); },
    });
    const on = (event, fn) => sdk.addListener(event, arg => { if (this.#sdk === sdk) fn(arg); });
    this.#sdk = sdk;
    on('ready', ({ device_id }) => {
      this.#deviceId = device_id;
      for (const w of this.#onDevice.splice(0)) w.resolve();
    });
    on('not_ready', () => this.#onOffline());
    on('player_state_changed', s => this.#onState(s));
    on('autoplay_failed', () => this.#onBlocked());
    on('playback_error', ({ message }) => this.#onPlaybackError(message));
    on('initialization_error', () => this.#drop(sdk, failure('这个浏览器放不了 Spotify（缺少 Widevine，或者页面不是从本机打开的）', true)));
    on('authentication_error', () => this.#drop(sdk, failure('Spotify 登录失效了，去 Settings 里重新连接', true)));
    on('account_error', () => this.#drop(sdk, failure('需要 Spotify Premium 才能播放', true)));
    const connected = sdk.connect().then(ok => { if (!ok) throw failure('连不上 Spotify', true); });
    await Promise.all([connected, this.#device()]).catch(e => { this.#drop(sdk, e); throw e; });
    this.applyVolume();
  }

  // 整个 SDK 播放器不能用了：扔掉，下次重新建
  #drop(sdk, error) {
    if (this.#sdk !== sdk) return;
    sdk.disconnect();
    this.#sdk = this.#ready = this.#deviceId = null;
    this.#attached = false;
    const waiting = this.#onDevice.splice(0);
    for (const w of waiting) w.reject(error);
    if (!waiting.length && this.track && this.wanted) this.fail(error);
  }

  #device() {
    if (this.#deviceId) return Promise.resolve();
    let waiter;
    const ready = new Promise((resolve, reject) => { waiter = { resolve, reject }; });
    this.#onDevice.push(waiter);
    return within(SCRIPT_TIMEOUT, ready, '和 Spotify 断开了，检查一下网络')
      .finally(() => { this.#onDevice = this.#onDevice.filter(w => w !== waiter); });
  }

  // ---- 放歌 ----

  async #start() {
    const { track } = this;
    if (this.#starting === track) return; // 还在路上，不用再来一次
    this.#starting = track;
    try {
      this.#ready ??= this.#create();
      await this.#ready.catch(e => { this.#ready = null; throw e; });
      await this.#device();
      // 连着切歌时按顺序发，不然后发的可能先到
      await Promise.race([this.#lastPut, sleep(2000)]);
      if (this.track !== track || !this.wanted) return;
      const put = fetch('/api/spotify/play', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: this.#deviceId, uri: track.id, positionMs: Math.round(this.#base * 1000) }),
      });
      this.#lastPut = put.catch(() => {});
      const r = await put.catch(() => { throw failure('连不上 Claudio 服务', true); });
      if (this.track !== track || r.status === 409) return; // 409：已经点了更新的歌
      if (!r.ok) {
        const { error } = await r.json().catch(() => ({}));
        // 400 是这首歌的问题；其它（没 Premium、限流、断网……）换一首也一样
        const e = failure(error ?? `Spotify 返回错误 ${r.status}`, r.status !== 400);
        if (r.status === 404) this.#drop(this.#sdk, e); // 设备不认了（比如换了账号），下次重新建一个
        throw e;
      }
      this.#attached = true;
      if (!this.started && this.wanted) this.watch(() => this.fail(failure('Spotify 一直没开始放')));
      this.#onState(await this.#sdk?.getCurrentState());
    } catch (e) {
      if (this.track === track) this.fail(e);
    } finally {
      if (this.#starting === track) this.#starting = null;
    }
  }

  async #resume() {
    const { track } = this;
    const sdk = this.#sdk;
    await Promise.race([sdk.resume().catch(() => {}), sleep(2000)]);
    // 本来就在放的话（点了正在放的这首），不会再来状态，自己问一下
    const s = await sdk.getCurrentState().catch(() => null);
    if (this.track === track && this.wanted && s && !s.paused) this.#onState(s);
    await sleep(1500);
    // 没反应：这个设备已经不是当前设备了，从头点一次
    if (this.track === track && this.wanted && !this.sounding && this.#attached) {
      this.#attached = this.started = false;
      this.#start();
    }
  }

  // 真正停下之前，还会收到几个「在放」的旧状态，别当成又开始了：
  // 看到一次停下，或者过了这段时间，才重新相信
  #sdkPause() {
    this.#hushUntil = Date.now() + 1500;
    this.#sdk?.pause().catch(() => {});
  }

  #onState(s) {
    const { track } = this;
    if (!track) {
      if (s && !s.paused) this.#sdkPause(); // 已经换到别的来源了
      return;
    }
    if (this.broken) return;
    if (!s) { // 被别的设备接走了
      if (!this.started) return;
      this.#detach();
      this.wanted = false;
      this.emit('paused');
      return;
    }

    const now = s.track_window.current_track;
    if (!now) return;
    const ours = now.uri === track.id || now.linked_from?.uri === track.id || now.uri === this.#versions.get(track.id);
    if (!ours) {
      if (this.started) { // 这首过去了，Spotify 自己接了别的
        if (!s.paused) this.#sdkPause();
        this.#finish();
        return;
      }
      // 连着切歌又按了暂停：前面点的那首这时才开始响
      if (!s.paused && !this.wanted) { this.#sdkPause(); return; }
      // 刚点的歌被换成了本地区的版本；上一首的旧状态不算
      if (!this.#attached || s.paused || now.uri === this.#before) return;
      this.#versions.set(track.id, now.uri);
    }
    this.#heard = now.uri;
    const before = this.position;
    if (s.duration) this.#length = s.duration / 1000;

    if (!s.paused) {
      // 账号开着单曲循环：快到头时突然回到开头，算放完了
      if (this.sounding && this.#length && before > this.#length - 2 && s.position < 2000) {
        this.#sdkPause();
        this.#finish();
        return;
      }
      this.#base = s.position / 1000;
      this.#stamp = Date.now();
      const first = !this.started;
      this.started = this.#attached = true;
      this.watch(null);
      if (first && !this.wanted) { // 加载途中按了暂停
        this.#sdkPause();
        return;
      }
      if (!this.wanted && Date.now() < this.#hushUntil) return;
      this.wanted = true;
      if (this.sounding) return;
      this.setSounding(true);
      this.emit('playing');
      return;
    }

    this.#hushUntil = 0;
    if (!this.sounding || s.loading) return; // 我们自己暂停的，或者还没开始
    // SDK 没有「放完」事件：停在 0，而且这首已经进了 previous_tracks（或刚才快到头了）。
    // 同样的状态会来好几遍，#finish 之后都不再理会
    const played = s.track_window.previous_tracks?.some(t => t.uri === now.uri);
    if (s.position === 0 && (played || (this.#length && before > this.#length - 2))) {
      this.#finish();
      return;
    }
    this.#base = s.position / 1000;
    this.setSounding(false);
    this.wanted = false;
    this.emit('paused');
  }

  #finish() {
    this.#detach();
    this.wanted = false;
    this.emit('ended');
  }

  // 这首不在 SDK 里了，记住进度，再放要重新点
  #detach() {
    this.#base = this.position;
    this.#attached = this.started = false;
    this.setSounding(false);
  }

  async #checkOverdue() {
    const { track } = this;
    this.#stamp = Date.now(); // 等回答的时候别重复问
    this.#base = this.#length;
    const s = await this.#sdk.getCurrentState().catch(() => null);
    if (this.track !== track || !this.sounding) return;
    if (s && !s.paused && s.position / 1000 < this.#length - 1) this.#onState(s);
    else this.#finish();
  }

  #onOffline() {
    this.#deviceId = null;
    if (!this.track || !this.#attached) return;
    this.#detach();
    if (this.wanted) this.#start(); // SDK 会自己重连，等它回来
  }

  #onBlocked() {
    if (!this.track) return;
    this.#detach();
    this.wanted = false;
    this.watch(null);
    this.#sdkPause();
    this.emit('blocked');
  }

  #onPlaybackError(message) {
    // 没有歌时调了 pause 也会报这个，无害
    if (!this.track || !this.wanted || /no list was loaded/i.test(message)) return;
    if (this.sounding) {
      // 放到一半的错误不一定致命，看它停没停
      this.#sdk.getCurrentState().catch(() => null).then(s => {
        if (this.sounding && (!s || s.paused)) this.fail({ message: 'Spotify 播放中断' });
      });
      return;
    }
    this.fail({ message: `Spotify 放不了这首（${message}）` });
  }
}

window.Engines = { AudioEngine, YouTubeEngine, SpotifyEngine };
