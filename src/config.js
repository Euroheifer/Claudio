// 用户设置。优先级：设置页里填的（SQLite）> 环境变量 > 默认值
import * as state from './state.js';

export const SOURCE_IDS = ['ncm', 'youtube', 'spotify'];

const FIELDS = {
  sources:         { default: SOURCE_IDS }, // 启用的来源，按优先级排序
  youtubeApiKey:   { env: 'YOUTUBE_API_KEY', secret: true },
  spotifyClientId: { env: 'SPOTIFY_CLIENT_ID' },
  claudeBin:       { env: 'CLAUDE_BIN' },
  fishApiKey:      { env: 'FISH_API_KEY', secret: true },
  fishVoiceId:     { env: 'FISH_VOICE_ID' },
};

const saved = () => state.getPref('settings') ?? {};

export function get(key) {
  const f = FIELDS[key];
  return saved()[key] || (f.env && process.env[f.env]) || f.default || '';
}

// 给界面看的：密钥只说有没有、末四位，不回传原文
export function view() {
  return Object.fromEntries(Object.entries(FIELDS).map(([k, f]) => {
    const v = get(k);
    return [k, f.secret ? { set: Boolean(v), hint: v ? `…${v.slice(-4)}` : '' } : v];
  }));
}

// 只改传进来的字段；空字符串 = 清除
export function update(patch) {
  const next = saved();
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (!Object.hasOwn(FIELDS, k)) throw new Error(`unknown setting: ${k}`);
    if (k === 'sources') {
      if (!Array.isArray(v) || !v.length || new Set(v).size !== v.length || !v.every(s => SOURCE_IDS.includes(s))) {
        throw new Error('sources 至少要留一个');
      }
      next[k] = v;
    } else {
      if (typeof v !== 'string') throw new Error(`${k} must be a string`);
      next[k] = v.trim();
    }
  }
  state.setPref('settings', next);
  return view();
}
