// 音乐来源。每个来源模块导出：
//   id, label
//   ready()                    配置好了、现在能搜吗（同步）
//   search(query, { limit })   → Track[]；查不成就 throw Error（message 会给用户看）
//
// Track = { source, id, name, artists: string[], album, duration(ms) }
// id 在所有来源里唯一：网易云是数字，YouTube 是 "youtube:<videoId>"，Spotify 是 "spotify:track:<id>"
import * as config from '../config.js';
import * as ncm from './ncm.js';
import * as youtube from './youtube.js';
import * as spotify from './spotify.js';

export const all = { ncm, youtube, spotify };

export function active() {
  return config.get('sources').map(id => all[id]).filter(s => s.ready());
}

// 「youtube: lofi」→ 只在 YouTube 找 lofi；没写来源，only 就是 undefined
const PREFIX = /^(网易云|youtube|油管|spotify)\s*[:：]\s*/i;
const ALIAS = { 网易云: 'ncm', youtube: 'youtube', 油管: 'youtube', spotify: 'spotify' };

export function parseQuery(text) {
  const q = String(text ?? '').trim();
  return { query: q.replace(PREFIX, ''), only: ALIAS[PREFIX.exec(q)?.[1].toLowerCase()] };
}

// 按优先级找，第一个有结果的来源算数。only: 只查这一个来源。
// 都没结果时，只要有来源没查成就 throw，免得把「没查成」说成「没这首歌」
export async function search(query, { limit = 10, only } = {}) {
  let list = active();
  if (only) {
    list = [all[only]];
    if (!all[only].ready()) throw new Error(`${all[only].label} 还没设置好，去 Settings 里连接`);
  }
  if (!list.length) throw new Error('没有可用的音乐来源，去 Settings 里设置');
  const errors = [];
  for (const s of list) {
    try {
      const hits = await s.search(query, { limit });
      if (hits.length) return hits;
    } catch (e) {
      errors.push(`${s.label}: ${e.message}`);
    }
  }
  if (errors.length) throw new Error(errors.join('；'));
  return [];
}

// matched / no-match（真的没有）/ error（没查成）。返回的 query 不带来源前缀
export async function resolve(text) {
  const { query, only } = parseQuery(text);
  if (!query) return { query: text, status: 'no-match' };
  try {
    const [top] = await search(query, { limit: 3, only });
    return top ? { query, ...top, status: 'matched' } : { query, status: 'no-match' };
  } catch (e) {
    return { query, status: 'error', error: e.message };
  }
}

// 同一首歌只留第一次出现的：界面靠 id 认位置。没找到的没有 id，都留着
export const resolveMany = async queries => (await Promise.all(queries.map(resolve)))
  .filter((s, i, all) => !s.id || all.findIndex(x => x.id === s.id) === i);
