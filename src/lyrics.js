// 歌词都来自网易云。Spotify 官方不给歌词，按歌名、歌手和时长去网易云找同一首
import { simplify } from './simplify.js';
import * as ncm from './sources/ncm.js';

const NONE = { synced: false, lines: [] };
const STAMP = /\[(\d+):(\d+)(?:[.:](\d+))?(?:-\d+)?\]/g; // 老歌词里有 [00:00.00-1]
const CREDIT = /^[^:：]{1,20}[:：]/; // 作词 : 某某

// at 是写在文件里的时刻，精确到百分之一秒，用来和翻译对上；t 是加上 offset 之后真正唱到的秒数
function stamped(lrc) {
  const offset = Number(/\[offset:\s*([+-]?\d+)\s*\]/i.exec(lrc)?.[1] ?? 0) / 1000;
  const out = [];
  for (const line of lrc.split('\n')) {
    const text = line.replace(STAMP, '').trim();
    if (!text) continue;
    for (const [, m, s, frac = ''] of line.matchAll(STAMP)) {
      const seconds = Number(m) * 60 + Number(s);
      out.push({ at: `${seconds}.${frac.slice(0, 2).padEnd(2, '0')}`, t: Math.max(0, seconds + Number(`0.${frac || 0}`) - offset), text });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

// → { synced, lines: [{ t(秒), text, translation }] }。没有时间轴的歌词 t 是 null
export function parse({ lrc = '', tlyric = '' }) {
  if (/纯音乐，\s*请您?欣赏/.test(lrc)) return NONE;
  // { 开头的是网易云自己的制作人员信息
  lrc = lrc.split('\n').filter(l => !l.startsWith('{')).join('\n');
  let lines = stamped(lrc);
  const synced = lines.length > 0;
  if (synced) {
    const translations = new Map(stamped(tlyric).map(l => [l.at, l.text]));
    lines = lines.map(({ at, t, text }) => ({ t, text, translation: translations.get(at) ?? null }));
  } else {
    lines = lrc.split('\n').map(l => l.trim()).filter(l => l && !/^\[.*\]$/.test(l))
      .map(text => ({ t: null, text, translation: null }));
  }
  if (lines.every(l => CREDIT.test(l.text))) return NONE; // 只写了谁作曲，没有词
  return { synced, lines };
}

// 去掉 (feat. X)、- Remastered 2011 这类说明；整个歌名都在括号里就留着
const bare = s => String(s).normalize('NFKC').replace(/\(.*?\)|\[.*?\]| - .*$|\s(feat|ft)\. .*$/gi, '').trim() || String(s);
// Spotify 上常是繁体，都转成简体再比
const clean = s => simplify(bare(s)).normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const same = (a, b) => a !== '' && a === b;

// 歌手可能是「G.E.M. 邓紫棋」这样中英并写，有一半对上就算
const halves = s => [clean(s).replace(/\P{Script=Han}/gu, ''), clean(s).replace(/\p{Script=Han}/gu, '')];
const sameArtist = (a, b) => halves(a).some((half, i) => same(half, halves(b)[i]));
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

// 歌名要对得上，而且歌手对得上。一边写 Jay Chou、一边写周杰伦时没法比，就看时长是不是几乎一样
export function pickSame(track, hits) {
  const cjk = CJK.test(track.artists.join());
  return hits
    .map(hit => ({
      hit,
      off: hit.duration && track.duration ? Math.abs(hit.duration - track.duration) / 1000 : Infinity,
      artist: track.artists.some(a => hit.artists.some(b => sameArtist(a, b))),
    }))
    .filter(c => same(clean(track.name), clean(c.hit.name)))
    .filter(c => c.artist || (c.off <= 2 && CJK.test(c.hit.artists.join()) !== cjk))
    .sort((a, b) => b.artist - a.artist || a.off - b.off);
}

async function find(track) {
  if (track.source === 'ncm') return parse(await ncm.lyric(track.id));
  const hits = await ncm.search(`${bare(track.name)} ${track.artists[0] ?? ''}`.trim(), { limit: 20 });
  for (const { hit, off } of pickSame(track, hits).slice(0, 3)) {
    const found = parse(await ncm.lyric(hit.id));
    if (!found.lines.length) continue;
    // 长度不同多半是另一个版本，时间轴对不上，只给文字
    return off <= 3 ? found : { synced: false, lines: found.lines.map(l => ({ ...l, t: null })) };
  }
  return NONE;
}

const cache = new Map(); // 来回切歌不用再查。没查成的不记，下次再试
export async function lyricsFor(track) {
  const key = `${track.source}:${track.id}`;
  if (cache.has(key)) return cache.get(key);
  const found = await find(track);
  if (cache.size >= 200) cache.delete(cache.keys().next().value);
  cache.set(key, found);
  return found;
}
