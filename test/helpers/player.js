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
  const playing = new WeakSet();
  Object.defineProperty(media, 'paused', { get() { return !playing.has(this); } });
  const position = new WeakMap();
  Object.defineProperty(media, 'currentTime', {
    get() { return position.get(this) ?? 0; },
    set(v) { position.set(this, v); },
  });
  // 和浏览器一样：换 src 就停下并回到开头
  const src = Object.getOwnPropertyDescriptor(media, 'src');
  Object.defineProperty(media, 'src', {
    ...src,
    set(v) { playing.delete(this); position.delete(this); src.set.call(this, v); },
  });
  media.play = async function () {
    playing.add(this);
    this.dispatchEvent(new window.Event('play'));
    this.dispatchEvent(new window.Event('playing'));
  };
  media.pause = function () {
    playing.delete(this);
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
    finishTrack() { playing.delete(audio); audio.dispatchEvent(new window.Event('ended')); },
    speaking: () => waitFor(() => !audio.paused && audio.src.includes('/tts/'), 'DJ to speak'),
    // 发一条消息并等到 HTTP 响应处理完
    async send(text) {
      $('#chat-input').value = text;
      $('#chat-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
      await waitFor(() => !$('#chat-form button').disabled, `reply to ${text}`);
    },
    async nowPlaying(name) {
      await waitFor(() => !audio.paused && audio.src.includes('/stream/') && p.title().startsWith(name), `"${name}" to play (title: ${p.title()}, paused: ${audio.paused})`);
    },
  };
  return p;
}
