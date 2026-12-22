import fs from 'node:fs';
import path from 'node:path';
import * as state from './state.js';
import * as sources from './sources/index.js';
import { APP_ROOT, DATA_DIR } from './paths.js';
import { localDay } from './time.js';

function readSafe(p) {
  try { return fs.readFileSync(p, 'utf8').trim(); }
  catch { return ''; }
}

export function readUserCorpus() {
  const dir = path.join(DATA_DIR, 'user');
  if (!fs.existsSync(dir)) return {};
  const out = {};
  for (const f of fs.readdirSync(dir)) {
    if (f.startsWith('.')) continue;
    if (f.includes('.example.')) continue;   // 模板不进 corpus
    out[f] = readSafe(path.join(dir, f));
  }
  return out;
}

export function readPersona() {
  return readSafe(path.join(APP_ROOT, 'prompts/dj-persona.md'));
}

// 把 messages 表里的一行变成一句对话；指令、搜歌、报错这些不算对话
function chatLine({ role, content }) {
  if (role === 'user') return `用户: ${content}`;
  let msg;
  try { msg = JSON.parse(content); } catch { return null; }
  const dj = role === 'scheduler' ? msg.result : msg;
  if (!dj?.say) return null;
  const picks = dj.play?.length ? `（推荐：${dj.play.join('、')}）` : '';
  return `Claudio: ${dj.say}${picks}`;
}

function recentChat(input) {
  const rows = state.getRecentMessages(20);
  // 当前这句已经入库了，但它在「当前输入」里单独给
  const last = rows.at(-1);
  if (last?.role === 'user' && String(last.content).trim() === input) rows.pop();
  return rows.map(chatLine).filter(Boolean).join('\n');
}

function sourcesLine() {
  const labels = ready => Object.values(sources.all).filter(s => s.ready() === ready).map(s => s.label).join('、');
  const missing = labels(false);
  return `已连接：${labels(true)}${missing && `；没连接：${missing}`}`;
}

export function buildSystemPrompt({ env = {}, input = '', trail = [] } = {}) {
  const persona = readPersona();
  const corpus = readUserCorpus();
  const corpusBlock = Object.entries(corpus)
    .map(([name, body]) => `### ${name}\n${body}`)
    .join('\n\n');

  const recentPlays = state.getRecentPlays(20);
  const memoryBlock = recentPlays.length
    ? recentPlays.map(p => `- ${p.title ?? '?'} / ${p.artist ?? '?'}`).join('\n')
    : '(none yet)';

  const now = new Date();
  const tz = process.env.TZ ?? 'Asia/Singapore';
  const envBlock = JSON.stringify({
    now: now.toISOString(),
    timezone: tz,
    localTime: now.toLocaleString('sv-SE', { timeZone: tz, hour12: false }), // YYYY-MM-DD HH:MM:SS
    weekday: now.toLocaleString('en-US', { timeZone: tz, weekday: 'long' }),
    todayPlan: state.getPlan(localDay(now)),
    ...env,
  }, null, 2);

  const trailBlock = trail.length ? trail.join('\n') : '(none)';

  return [
    `# 1. 角色 / DJ persona\n${persona || '(persona not yet defined)'}`,
    `# 2. 用户品味语料\n${corpusBlock || '(empty)'}`,
    `# 3. 环境\n${envBlock}`,
    `# 4. 已检索记忆\n## 最近播放（新 → 旧）\n${memoryBlock}\n\n## 最近对话（旧 → 新）\n${recentChat(input) || '(none yet)'}`,
    `# 5. 当前输入\n${input}`,
    `# 6. 执行轨迹\n${trailBlock}`,
    `# 输出要求\n只回复一个 JSON 对象，依次是 say / play / reason 三个键：\n` +
      `- say: 发在聊天框里的话，中文，1-3 句，80 字以内；用户明确要你细说时可以更长\n` +
      `- play: 推荐播放的歌曲数组，每项形如 "歌名 - 艺人"。` +
      `用户点名要在哪个来源找时，每项前面才加上来源，如 "YouTube: 歌名 - 艺人"（${sourcesLine()}）；` +
      `点名的没连接，就在 say 里请用户去 Settings 连接，play 留空\n` +
      `- reason: 为什么这样选，一句话，20 字以内`,
  ].join('\n\n');
}
