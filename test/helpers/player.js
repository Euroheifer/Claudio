// 在 jsdom 里跑真实的 public/app.js，连真实的测试 server。
// jsdom 不实现音频播放，所以只补 <audio> 的 play/pause/currentTime。
import fs from 'node:fs';
import { JSDOM } from 'jsdom';
import { waitFor } from './app.js';

const read = f => fs.readFileSync(new URL(`../../public/${f}`, import.meta.url), 'utf8');

export async function openPlayer(t, app) {
  const dom = new JSDOM(read('index.html'), { url: app.base + '/', runScripts: 'outside-only' });
  const { window } = dom;
  const { document } = window;
  t.after(() => window.close());

  window.fetch = (u, o) => fetch(new URL(u, app.base), o);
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
  // Chromium 加载失败时 paused 会变回 true，但不发 pause 事件
  const fail = el => { halt(el); el.dispatchEvent(new window.Event('error')); };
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

  window.eval(read('app.js'));
  const $ = s => document.querySelector(s);
  await waitFor(() => $('#status').textContent === 'open', 'websocket');

  const audio = $('#audio');
  const p = {
    audio,
    title: () => $('#now-title').textContent,
    queue: () => [...document.querySelectorAll('#queue .name')].map(e => e.textContent),
    chat: () => $('#chat-log').textContent,
    click: s => $(s).click(),
    // 用户看得见的文字；藏在 hidden 里的返回空
    visibleText: s => ($(s).closest('[hidden]') ? '' : $(s).textContent),
    queueText: () => $('#queue').textContent,
    finishTrack() { halt(audio); audio.dispatchEvent(new window.Event('ended')); },
    speaking: () => waitFor(() => sounding.has(audio) && audio.src.includes('/tts/'), 'DJ to speak'),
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
