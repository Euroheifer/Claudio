// YouTube：搜索走 Data API v3，播放由浏览器里的官方 IFrame 播放器负责
import express from 'express';
import * as config from '../config.js';
import * as state from '../state.js';
import { simplify } from '../simplify.js';

export const id = 'youtube';
export const label = 'YouTube';
export const router = express.Router();   // 挂在 /api/youtube

export const ready = () => Boolean(config.get('youtubeApiKey'));

const API_BASE = process.env.YOUTUBE_API_BASE || 'https://www.googleapis.com/youtube/v3';
const TIMEOUT_MS = Number(process.env.YOUTUBE_TIMEOUT_MS) || 8000;
const FETCH_COUNT = 20; // 取多取少都算一次配额；多取一些，过滤后还够用

const HOUR = 3600_000;
const CACHE_MAX = 200;

const words = s => s.normalize('NFKC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

// ---- API ----

// 只用自己写的文案：原始错误可能带着含 key 的 URL
function explain(status, error) {
  const reasons = [...(error?.errors ?? []), ...(error?.details ?? [])].map(e => e.reason);
  const has = (...names) => names.some(n => reasons.includes(n));
  const message = String(error?.message ?? '');

  if (has('keyInvalid', 'keyExpired', 'API_KEY_INVALID') || /API key (not valid|expired)/i.test(message)) {
    return 'API key 不对或已失效，去 Settings 里检查';
  }
  if (has('accessNotConfigured', 'SERVICE_DISABLED')) {
    return '这个 key 所在的 Google Cloud 项目还没启用 YouTube Data API v3，启用后等几分钟再试';
  }
  if (has('ipRefererBlocked') || reasons.some(r => /^API_KEY_\w+_BLOCKED$/.test(r))) {
    return '这个 API key 的使用限制挡住了请求，去 Google Cloud 里放开 YouTube Data API v3';
  }
  if (has('quotaExceeded', 'dailyLimitExceeded') || /per day/i.test(message)) {
    return '今天的搜索次数用完了，太平洋时间午夜重置';
  }
  if (status === 429 || has('rateLimitExceeded', 'userRateLimitExceeded')) {
    return '请求太频繁，稍等一会儿再试';
  }
  return `服务返回错误 ${status}`;
}

async function call(method, params) {
  let res, body;
  try {
    const qs = new URLSearchParams({ ...params, key: config.get('youtubeApiKey') });
    res = await fetch(`${API_BASE}/${method}?${qs}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    body = await res.json().catch(e => {
      if (res.ok || e.name === 'TimeoutError') throw e;
      return null; // 出错时不一定是 JSON，有状态码就够了
    });
  } catch (e) {
    throw new Error(e.name === 'TimeoutError'
      ? '连接超时，检查网络或代理'
      : '连不上，检查网络或代理');
  }
  if (!res.ok) throw new Error(explain(res.status, body?.error));
  return body.items ?? [];
}

// ---- 转成 Track ----

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" };
const decode = s => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ENTITIES[e]);

// PT1H2M3S → 毫秒；直播是 P0D → 0
function parseDuration(iso) {
  const [, d, h, m, s] = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(iso ?? '') ?? [];
  return (((+d || 0) * 24 + (+h || 0)) * 60 + (+m || 0)) * 60_000 + (+s || 0) * 1000;
}

const toTrack = (videoId, name, channel, duration) => ({
  source: id,
  id: `youtube:${videoId}`,
  name,
  artists: [channel.replace(/ - Topic$/, '')],
  album: null,
  duration,
});

// 有年龄限制的视频在外站的播放器里放不了
const playable = v => v.status?.embeddable
  && v.snippet.liveBroadcastContent === 'none'
  && v.contentDetails?.contentRating?.ytRating !== 'ytAgeRestricted'
  && parseDuration(v.contentDetails?.duration) > 0;

// 基本保持 YouTube 的相关度顺序，只动两种：
// - 「歌名 歌手」正好对上的 Topic 频道（唱片公司发的原版音频）提前
// - 一小时循环之类的放最后，除非就是要找这个
const LOOP = /\d+\s*(hours?|hrs?|小时)|\bloop(ed)?\b|循环/i;
function rank(videos, query) {
  const wanted = words(query).sort().join(' ');
  const score = ({ snippet: { title, channelTitle } }) => {
    if (LOOP.test(title) && !LOOP.test(query)) return 1;
    const artist = channelTitle.replace(/ - Topic$/, '');
    return artist !== channelTitle && words(`${title} ${artist}`).sort().join(' ') === wanted ? -1 : 0;
  };
  return videos.sort((a, b) => score(a) - score(b));
}

// ---- 搜索 ----

// search.list 默认一天只有 100 次，搜过的存下来；条数封顶，prefs 不会一直变大
// 用数组不用对象：对象会把 "1989" 这样的 key 排到最前，先进先出就乱了
const loadCache = () => (state.getPref('youtube_cache') ?? []).filter(e => e.until > Date.now());

function remember(key, tracks, ttl) {
  const rest = loadCache().filter(e => e.key !== key);
  state.setPref('youtube_cache', [...rest, { key, tracks, until: Date.now() + ttl }].slice(-CACHE_MAX));
  return tracks;
}

async function lookup(query, key) {
  const found = (await call('search', {
    part: 'snippet', type: 'video', videoCategoryId: '10', videoEmbeddable: 'true',
    maxResults: FETCH_COUNT, q: query,
  })).filter(i => i.id?.videoId && i.snippet.liveBroadcastContent === 'none');
  // 刚发的歌可能明天就搜得到，「没有」不要记太久
  if (!found.length) return remember(key, [], 24 * HOUR);

  let details;
  try {
    details = await call('videos', {
      part: 'contentDetails,snippet,status', id: found.map(i => i.id.videoId).join(','),
    });
  } catch {
    // 歌已经找到了，只是不知道时长：照样能放。短暂记住，免得重试又花一次搜索
    return remember(key, found.map(({ id: { videoId }, snippet }) =>
      toTrack(videoId, decode(snippet.title), decode(snippet.channelTitle), null)), HOUR);
  }
  const byId = new Map(details.map(v => [v.id, v]));
  const videos = found.map(i => byId.get(i.id.videoId)).filter(v => v && playable(v));
  const tracks = rank(videos, query).map(v =>
    toTrack(v.id, v.snippet.title, v.snippet.channelTitle, parseDuration(v.contentDetails.duration)));
  return remember(key, tracks, (tracks.length ? 7 * 24 : 24) * HOUR);
}

export async function search(query, { limit = 10 } = {}) {
  const key = query.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');
  if (!key) return [];
  const cached = loadCache().find(e => e.key === key);
  const bad = blockedIds();
  return (cached?.tracks ?? await lookup(query, key)).filter(t => !bad.has(t.id)).slice(0, limit);
}

// ---- 放不了时换一个视频 ----

// 搜索接口说能嵌入，播放器里还是可能不让放（版权方单独设的、地区限制），放了才知道。记下来，以后不再选它。
// 0.3.1 的窗口开在 127.0.0.1，记下的多半是误报，所以换了个名字从头记
const loadBlocked = () => (state.getPref('youtube_refused') ?? []).filter(b => b.until > Date.now());
const blockedIds = () => new Set(loadBlocked().map(b => b.id));
export function block(trackId) {
  state.setPref('youtube_refused', [...loadBlocked().filter(b => b.id !== trackId), { id: trackId, until: Date.now() + 30 * 24 * HOUR }].slice(-500));
}

const NOT_ORIGINAL = /翻唱|伴奏|教学|\b(cover|karaoke|instrumental|reaction|tutorial)\b/i;
const contains = (text, wanted) => {
  const all = words(simplify(wanted)); // 网友上传的标题常是繁体
  const joined = words(simplify(text)).join(' ');
  return all.length > 0 && all.every(w => (/^[\p{ASCII}]+$/u.test(w) ? ` ${joined} `.includes(` ${w} `) : joined.includes(w)));
};

// 想听的到底是哪首：歌单里写的是「歌名 - 歌手」；没写全就从视频标题里猜
export function wantedSong({ query, name, artists, duration }) {
  const [asked, ...by] = query.split(/\s+[-–—]\s+/);
  // 也有人写「歌手 - 歌名」，所以只认写下的两半都在的视频；再认频道名的话，会换成同一个歌手的别的歌
  if (by.length) return { title: asked, artists: [by.join(' ')], duration };
  const parts = name.replace(/\(.*?\)|\[.*?\]|【.*?】/g, ' ').split(/\s+[-–—]\s+/).map(s => s.trim())
    .filter(s => s && !artists.some(a => contains(s, a) && contains(a, s)));
  const title = /《(.+?)》/.exec(name)?.[1] ?? parts.at(-1) ?? name;
  return { title, artists: contains(query, title) && contains(title, query) ? artists : [query, ...artists], duration };
}

// 同一首歌的另一个视频，网友上传的也行；没有就返回 null。exclude：已经在队列里的
export async function another(song, exclude = new Set()) {
  const near = (t, s) => Boolean(t.duration && song.duration) && Math.abs(t.duration - song.duration) <= s * 1000;
  const byArtist = t => song.artists.some(a => contains(`${t.name} ${t.artists.join(' ')}`, a));
  const score = t => (NOT_ORIGINAL.test(t.name) ? 4 : 0) + (byArtist(t) ? 0 : 2) + (near(t, 15) ? 0 : 1);
  const usable = t => !exclude.has(t.id) && contains(t.name, song.title) && (byArtist(t) || near(t, 5))
    // 长得多的是循环或合集，短得多的是片段
    && (!t.duration || !song.duration || (t.duration < song.duration * 2 && t.duration > song.duration / 2));
  // 前一种搜法的都试完了才用下一种，每种最多花一次配额。翻唱、伴奏留到最后
  const base = `${song.title} ${song.artists[0]}`;
  const spare = [];
  try {
    for (const query of [`${song.title} - ${song.artists[0]}`, `${base} 歌词`, `${base} lyrics`, `${base} live`, `${base} 翻唱`]) {
      const found = (await search(query, { limit: FETCH_COUNT })).filter(usable).sort((a, b) => score(a) - score(b));
      if (found.length && !NOT_ORIGINAL.test(found[0].name)) return found[0];
      spare.push(...found);
    }
  } catch (e) {
    if (!spare.length) throw e; // 比如配额用完了
  }
  return spare.sort((a, b) => score(a) - score(b))[0] ?? null;
}
