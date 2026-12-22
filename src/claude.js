import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import * as config from './config.js';

const isFile = p => { try { return fs.statSync(p).isFile(); } catch { return false; } };

// npm 装的 claude.cmd 只是个壳，真正要跑的在它最后一行："%dp0%\node_modules\…\claude.exe" %*
function unwrapShim(shim, { env, exists, readText }) {
  const dir = path.win32.dirname(shim);
  const target = readText(shim).match(/"%(?:~dp0|dp0%)\\([^"%]+\.(?:exe|[cm]?js))"\s+%\*/i)?.[1];
  if (!target) return null;
  const file = path.win32.join(dir, target);
  if (/\.exe$/i.test(file)) return { file, args: [] };
  const node = [dir, ...pathDirs(env), path.win32.join(env.ProgramFiles ?? 'C:\\Program Files', 'nodejs')]
    .map(d => path.win32.join(d, 'node.exe')).find(p => exists(p));
  return node ? { file: node, args: [file] } : null;
}

const pathDirs = env => (env.PATH ?? env.Path ?? '').split(';')
  .map(d => d.trim().replace(/^"|"$/g, '')).filter(d => path.win32.isAbsolute(d));

// 找到能直接 spawn 的 claude → { file, args }，找不到返回 null。
// Windows 上不能把 .cmd 交给 cmd.exe：提示词是多行的，而且里面有用户输入，引号没法保证安全。
export function resolveClaude(bin, {
  platform = process.platform, env = process.env, exists = isFile, readText = p => fs.readFileSync(p, 'utf8'),
} = {}) {
  // 资源管理器的「复制文件地址」会带引号
  const wanted = String(bin ?? '').trim().replace(/^"(.*)"$/, '$1') || 'claude';
  if (platform !== 'win32') return { file: wanted, args: [] };

  const win = path.win32;
  const named = /[\\/]/.test(wanted)
    ? [wanted]
    : [
      ...pathDirs(env).map(d => win.join(d, wanted)),
      env.USERPROFILE && win.join(env.USERPROFILE, '.local\\bin', wanted), // 官方安装脚本
      env.APPDATA && win.join(env.APPDATA, 'npm', wanted),
      env.LOCALAPPDATA && win.join(env.LOCALAPPDATA, 'Microsoft\\WinGet\\Links', wanted),
    ].filter(Boolean);

  for (const base of named) {
    const stem = base.replace(/\.(exe|cmd|ps1)$/i, '');
    if (!/\.(cmd|ps1)$/i.test(base) && exists(`${stem}.exe`)) return { file: `${stem}.exe`, args: [] };
    if (exists(`${stem}.cmd`)) {
      const real = unwrapShim(`${stem}.cmd`, { env, exists, readText });
      if (real && exists(real.file)) return real;
    }
  }
  return null;
}

const NOT_FOUND = '找不到 Claude Code，DJ 说不了话。请先安装 Claude Code（claude.com/claude-code），'
  + '在终端里运行一次 claude 完成登录；已经装了的话，到 Settings 里填上 claude 的完整路径。';

// 桌面版用它把系统代理交给 claude
let extraEnv = async () => ({});
export function setExtraEnv(fn) { extraEnv = fn; }

// 只要一个会说话的 DJ：不载入编程用的提示词、工具、插件和 MCP（那些有三万多 token，每句话都要重读一遍）。
// 登录、模型、~/.claude/settings.json 里的代理和自定义地址照常生效。
const LEAN = [
  ['--safe-mode'],
  ['--strict-mcp-config'],
  ['--tools='],
  ['--effort', 'low'],
  ['--no-session-persistence'],
  ['--include-partial-messages'],
];
const unsupported = new Set(); // 旧版 claude 不认识的选项，碰到一次就不再给

// onSay(目前写出来的 say)：边写边回报
export async function askClaude({ prompt, system, onSay, timeoutMs = 120_000 } = {}) {
  const claude = resolveClaude(config.get('claudeBin'));
  if (!claude) throw new Error(NOT_FOUND);
  const env = { ...process.env, ...await extraEnv() };

  // Windows 的命令行最长 32767 个字符，口味语料一长就超了，所以用文件传
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-'));
  const file = path.join(tmp, 'system.md');
  fs.writeFileSync(file, system ?? '');
  const required = [...claude.args, '-p', '--output-format', 'stream-json', '--verbose', '--system-prompt-file', file];
  try {
    for (;;) {
      const lean = LEAN.filter(([flag]) => !unsupported.has(flag));
      try {
        return await runClaude(claude.file, [...required, ...lean.flat()], { env, prompt, onSay, timeoutMs });
      } catch (e) {
        const unknown = /unknown option '([^']+)'/.exec(e.message)?.[1];
        if (!lean.some(([flag]) => flag === unknown)) throw e;
        unsupported.add(unknown);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function runClaude(file, args, { env, prompt, onSay, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const cp = spawn(file, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    cp.stdout.setEncoding('utf8'); // 汉字可能正好被切在两个 chunk 中间
    cp.stderr.setEncoding('utf8');

    let err = '';
    let other = '';      // stdout 里不是 JSON 的行，出错时可能就是原因
    let result = null;   // 最后那条 { type: 'result' }
    let written = '';
    let said = '';
    const timer = setTimeout(() => {
      cp.kill('SIGTERM');
      reject(new Error(`claude timeout after ${timeoutMs}ms`));
    }, timeoutMs);

    const onLine = line => {
      let msg;
      try { msg = JSON.parse(line); } catch { other += `${line}\n`; return; }
      if (msg.type === 'result') result = msg;
      const delta = msg.type === 'stream_event' && msg.event?.delta;
      if (!onSay || delta?.type !== 'text_delta') return;
      written += delta.text;
      const say = partialSay(written);
      if (say && say !== said) onSay(said = say);
    };
    const lines = readline.createInterface({ input: cp.stdout, crlfDelay: Infinity });
    lines.on('line', onLine);
    const allRead = once(lines, 'close');

    cp.stderr.on('data', d => { err += d; });
    cp.stdin.on('error', () => {}); // claude 没读完就退出了：原因看退出码，别让 EPIPE 弄崩整个进程
    cp.on('error', e => {
      clearTimeout(timer);
      reject(e.code === 'ENOENT' ? new Error(NOT_FOUND) : e);
    });
    cp.on('close', async code => {
      clearTimeout(timer);
      await allRead;
      if (code === 0 && result && !result.is_error) return resolve(parseDjResponse(result.result ?? ''));
      const detail = result?.result || err || other;
      if (/\/login|not logged in|invalid api key/i.test(detail)) {
        return reject(new Error('Claude Code 还没登录：打开终端运行一次 claude，按提示登录后再试。'));
      }
      reject(new Error(`claude exited ${code}: ${detail.trim().slice(0, 500) || '没有回复'}`));
    });

    cp.stdin.end(prompt ?? '');
  });
}

// 从还没写完的 JSON 里取出 say 目前的内容
export function partialSay(text) {
  const body = /"say"\s*:\s*"((?:[^"\\]|\\u[0-9a-f]{4}|\\[^u])*)/i.exec(text)?.[1];
  try { return body ? JSON.parse(`"${body}"`) : ''; } catch { return ''; }
}

function parseDjResponse(text) {
  const fenced = text.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/);
  const candidate = fenced ? fenced[1] : text.match(/\{[\s\S]*\}/)?.[0];
  if (candidate) {
    try {
      const obj = JSON.parse(candidate);
      return {
        ...obj,
        say: typeof obj.say === 'string' ? obj.say : text,
        play: Array.isArray(obj.play) ? obj.play : [],
        reason: typeof obj.reason === 'string' ? obj.reason : '',
      };
    } catch {}
  }
  return { say: text, play: [], reason: '' };
}
