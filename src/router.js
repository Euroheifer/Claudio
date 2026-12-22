import { askClaude } from './claude.js';
import { buildSystemPrompt } from './context.js';
import * as sources from './sources/index.js';

const CMD_PATTERNS = [
  { re: /^(下一首|跳过|next|skip)\s*$/i,        action: 'next'   },
  { re: /^(上一首|prev|previous)\s*$/i,         action: 'prev'   },
  { re: /^(暂停|pause)\s*$/i,                   action: 'pause'  },
  { re: /^(播放|继续|play|resume)\s*$/i,        action: 'play'   },
  { re: /^(静音|mute)\s*$/i,                    action: 'mute'   },
];

// autoplay: 「播放 X」要直接放出来，「搜歌 X」只列结果
const MUSIC_PREFIXES = [
  { re: /^搜(歌|索)\s+/, autoplay: false },
  { re: /^播放\s+/,      autoplay: true  },
  { re: /^来一首\s+/,    autoplay: true  },
  { re: /^play\s+/i,     autoplay: true  },
];

// 「来一首 youtube: lofi」只在指定的来源里找
const SOURCE_PREFIX = /^(网易云|youtube|油管|spotify)\s*[:：]\s*/i;
const SOURCE_ALIAS = { 网易云: 'ncm', youtube: 'youtube', 油管: 'youtube', spotify: 'spotify' };

// onSay：DJ 边写边回报，开始想的时候先来一次空的
export async function route(message, { onSay } = {}) {
  const text = String(message ?? '').trim();
  if (!text) return { kind: 'noop' };

  for (const { re, action } of CMD_PATTERNS) {
    if (re.test(text)) return { kind: 'cmd', action };
  }

  for (const { re, autoplay } of MUSIC_PREFIXES) {
    if (re.test(text)) {
      const wanted = text.replace(re, '').trim();
      const only = SOURCE_ALIAS[SOURCE_PREFIX.exec(wanted)?.[1].toLowerCase()];
      const query = wanted.replace(SOURCE_PREFIX, '');
      try {
        const hits = await sources.search(query, { limit: 5, only });
        return { kind: 'music', query, autoplay, hits };
      } catch (e) {
        return { kind: 'music', query, autoplay, hits: [], error: e.message };
      }
    }
  }

  onSay?.('');
  const system = buildSystemPrompt({ input: text });
  const result = await askClaude({ prompt: text, system, onSay });
  return { kind: 'claude', ...result };
}
